import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import providerUsagePlugin, { createProviderUsagePlugin } from "./dist/provider-usage-base.js";
import { codexAccountKey, actualPlanLabel, selectAccountResources } from "./usage-policy";
import type { CollectorOptions } from "./collector-adapter";

const usageListMethod = "provider-usage.v1.listResources";
const usageFetchMethod = "provider-usage.v1.getResource";

describe("PLUG-82 Usage Integration with real A and fake-host DI", () => {
  let tmpUserHome: string;
  let currentTime: number;
  let originalGlobalFetch: typeof globalThis.fetch;
  const fakeHosts: ReturnType<typeof createFakePluginHost>[] = [];

  beforeEach(() => {
    tmpUserHome = fs.mkdtempSync(path.join(os.tmpdir(), "usage-int-"));
    currentTime = 1_700_000_000_000;
    originalGlobalFetch = globalThis.fetch;
    // Real external network calls fail-fast
    globalThis.fetch = vi.fn(async () => {
      throw new Error("Real global fetch is forbidden in isolated tests");
    }) as any;
  });

  afterEach(async () => {
    for (const host of fakeHosts.splice(0)) await host.harness.lifecycle.dispose();
    globalThis.fetch = originalGlobalFetch;
    try {
      fs.rmSync(tmpUserHome, { recursive: true, force: true });
    } catch {}
    vi.restoreAllMocks();
  });

  type Host = {
    id: string;
    name: string;
    status: "connected" | "disconnected";
    type?: string;
  };

  type DiscoveredSource = {
    pluginId: string;
    displayName?: string;
  };

  type TestRigConfig = {
    hosts?: Host[];
    primaryHostId?: string;
    sources?: DiscoveredSource[];
    inventories?: Record<string, { label?: string; resources: any[]; error?: string | null }>;
    measurements?: Record<string, any | (() => any)>;
    providers?: any[];
    piAuth?: any;
    piUsageResponse?: { status: number; body: any } | (() => { status: number; body: any });
    piRunner?: (cmd: string, args: string[]) => string;
    spawnRunner?: (bin: string, args: string[], opts?: any) => any;
    now?: () => number;
    antigravityProfile?: any;
  };

  function setupHarness(cfg: TestRigConfig) {
    const hostsList: Host[] = cfg.hosts ?? [
      { id: "host-primary", name: "Primary Server", status: "connected" },
      { id: "host-remote", name: "Remote Host", status: "connected" },
    ];
    const primaryHostId = cfg.primaryHostId ?? "host-primary";
    const sourcesList = cfg.sources ?? [
      { pluginId: "source-native", displayName: "Native Codex" },
    ];
    const providersList = cfg.providers ?? [
      { id: "codex", displayName: "Codex", logoUrl: null },
      { id: "claude-code", displayName: "Claude", logoUrl: null },
      { id: "agy", displayName: "Antigravity", logoUrl: null },
    ];

    const inventoryMap = new Map<string, { label?: string; resources: any[]; error?: string | null }>(
      Object.entries(
        cfg.inventories ?? {
          "source-native": {
            resources: [
              {
                id: "res-native-1",
                label: "Codex Native Primary",
                providerId: "codex",
                scope: { kind: "host", hostId: "host-primary", hostName: "Primary Server" },
                accountKey: "openai:chatgpt:team-acc-1",
              },
            ],
          },
        },
      ),
    );

    const measurementMap = new Map<string, any | (() => any)>(
      Object.entries(cfg.measurements ?? {}),
    );

    // Setup Pi auth file if provided
    if (cfg.piAuth !== undefined) {
      const piDir = path.join(tmpUserHome, ".pi", "agent");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify(cfg.piAuth, null, 2));
    }

    // Setup native Antigravity ACP profile if provided
    if (cfg.antigravityProfile !== undefined) {
      const agDir = path.join(tmpUserHome, ".gemini", "antigravity-acp");
      fs.mkdirSync(agDir, { recursive: true });
      fs.writeFileSync(path.join(agDir, "acp_token.json"), JSON.stringify(cfg.antigravityProfile));
    }

    // Mock fetch for Pi
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = url.toString();
      if (urlStr.includes("chatgpt.com/backend-api/wham/usage")) {
        if (!cfg.piUsageResponse) {
          throw new Error("No Pi usage response configured in test");
        }
        const resp =
          typeof cfg.piUsageResponse === "function"
            ? cfg.piUsageResponse()
            : cfg.piUsageResponse;
        return {
          ok: resp.status >= 200 && resp.status < 300,
          status: resp.status,
          json: async () => resp.body,
          text: async () => JSON.stringify(resp.body),
        } as Response;
      }
      throw new Error(`Unexpected fetch URL in test: ${urlStr}`);
    });

    // Mock runner for Pi CLI
    const mockRunner = vi.fn((file: string, args: string[]) => {
      if (cfg.piRunner) {
        return cfg.piRunner(file, args);
      }
      if (file === "pi" && args.includes("print-bearer-token")) {
        throw new Error("pi auth token print failed in test");
      }
      throw new Error(`Unexpected command in test: ${file} ${args.join(" ")}`);
    });

    const mockSpawn = vi.fn((bin: string, args: string[], opts?: any) => {
      if (cfg.spawnRunner) {
        return cfg.spawnRunner(bin, args, opts);
      }
      const stdout = new EventEmitter();
      const stderr = new EventEmitter();
      const proc = new EventEmitter() as any;
      proc.stdout = stdout;
      proc.stderr = stderr;
      setTimeout(() => {
        proc.emit("close", 0);
      }, 5);
      return proc;
    });

    const fakeHost = createFakePluginHost({ pluginId: "usage-pro" });
    fakeHosts.push(fakeHost);

    fakeHost.harness.sdk.stub("hosts.list", async () => {
      return hostsList.map((h) =>
        makeHostResponse({
          id: h.id,
          name: h.name,
          status: h.status,
          type: (h.type ?? "persistent") as any,
        }),
      );
    });

    fakeHost.harness.sdk.stub("plugins.experimental_discoverRpc", async ({ method }: { method: string }) => {
      if (method === usageListMethod) {
        return sourcesList;
      }
      return [];
    });

    fakeHost.harness.sdk.stub("providers.list", async () => providersList);

    fakeHost.harness.sdk.stub("system.config", async () => ({ primaryHostId }));

    const rpcCalls: { pluginId: string; method: string; resourceId?: string }[] = [];
    fakeHost.harness.sdk.stub("plugins.callRpc", async ({ pluginId, method, input, outputSchema }: any) => {
      rpcCalls.push({ pluginId, method, resourceId: input?.resourceId });
      if (method === usageListMethod) {
        const inv = inventoryMap.get(pluginId);
        if (!inv) {
          throw new Error(`Plugin ${pluginId} listing failed`);
        }
        if (inv.error) {
          throw new Error(inv.error);
        }
        return outputSchema.parse({
          label: inv.label,
          resources: inv.resources.map((resource: any) => ({
            ...resource, label: resource.label ?? resource.id,
            scope: resource.scope.kind === "host"
              ? { ...resource.scope, hostName: resource.scope.hostName ?? resource.scope.hostId }
              : resource.scope,
          })),
        });
      }
      if (method === usageFetchMethod) {
        const key = `${pluginId}:${input.resourceId}`;
        const m = measurementMap.get(key);
        if (m === undefined) {
          throw new Error(`No measurement configured for ${key}`);
        }
        const raw = typeof m === "function" ? await m() : m;
        // Complete deterministic source fixtures, then enforce the real cross-plugin contract.
        return outputSchema.parse({
          ...raw, accountKey: raw.accountKey ?? null, observedAt: raw.observedAt ?? null,
          usage: {
            accountEmail: null, planLabel: null, plan: null, ...raw.usage,
            ...(raw.usage.status === "error" ? { message: raw.usage.message ?? "Fixture source failure" } : {}),
            ...(raw.usage.status === "ok" ? { windows: raw.usage.windows.map((window: any, index: number) => ({
              id: "fixture-window-" + index, kind: "custom", model: null, resetsAt: null, cost: null, ...window,
            })) } : {}),
          },
        });
      }
      throw new Error(`Unhandled RPC method: ${method}`);
    });

    const collectorOpts: CollectorOptions = {
      userHome: () => tmpUserHome,
      fetch: mockFetch as any,
      runner: mockRunner as any,
      execFile: mockRunner as any,
      spawn: mockSpawn as any,
      now: cfg.now ?? (() => currentTime),
      argonStateDir: path.join(tmpUserHome, ".bb", "plugins", "provider-argon"),
      prewarm: false,
    };

    const registeredRpc = {
      getUsage: (input: any) => fakeHost.harness.behavior.callRpc("getUsage", input) as Promise<any>,
    };

    return {
      bb: fakeHost.bb,
      fakeHost,
      harness: fakeHost.harness,
      registeredRpc,
      inventoryMap,
      measurementMap,
      rpcCalls,
      mockFetch,
      mockRunner,
      mockSpawn,
      collectorOpts,
    };
  }

  // Row 1: Native/Pi same accountKey -> Exactly one card, real windows/plan, neither auth modified
  it("Scenario 1: Native and Pi with same accountKey are deduplicated to single card with actual plan", async () => {
    const accountId = "team-0000aaaa";
    const canonicalKey = codexAccountKey(accountId);

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary Server", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-native", displayName: "Native Codex" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-native-1",
              label: "Codex Native Primary",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary Server" },
              accountKey: canonicalKey,
            },
          ],
        },
      },
      measurements: {
        "source-native:res-native-1": {
          accountKey: canonicalKey,
          observedAt: currentTime - 10_000,
          usage: {
            status: "ok",
            accountEmail: "team@example.com",
            planLabel: "team",
            windows: [
              {
                label: "Five-hour limit",
                usedPercent: 42,
                resetsAt: new Date(currentTime + 3600000).toISOString(),
                cost: null,
              },
            ],
          },
        },
      },
      piAuth: {
        "openai-codex": {
          access: "valid-mock-token",
          accountId: accountId,
          expires: currentTime + 3_600_000,
        },
      },
      piUsageResponse: {
        status: 200,
        body: {
          plan_type: "team",
          email: "team@example.com",
          rate_limit: {
            primary_window: {
              used_percent: 42,
              reset_at: Math.floor((currentTime + 3600000) / 1000),
            },
            secondary_window: {
              used_percent: 15,
              reset_at: Math.floor((currentTime + 86400000) / 1000),
            },
          },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snapshot = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60_000,
    });

    const primary = snapshot.machines.find((m: any) => m.id === "host-primary");
    expect(primary).toBeDefined();

    const codexProviders = primary.providers.filter((p: any) => p.providerId === "codex");
    expect(codexProviders).toHaveLength(1);
    const card = codexProviders[0];
    expect(card.usage.status).toBe("ok");
    expect(card.usage.planLabel).toBe("Team");
    expect(card.usage.windows.length).toBeGreaterThanOrEqual(1);
    expect(card.accountKey).toBe(canonicalKey);
    expect(typeof card.observedAt).toBe("number");
    expect(card.accountLabel).not.toBe("Plus");
    expect(primary.error).toBeNull();
  });

  // Row 2: Different/unknown IDs, same email/percentages -> Separate cards
  it("Scenario 2: Different or unknown IDs with identical email/percentages remain separate cards", async () => {
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-native", displayName: "Native Codex" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-native-1",
              label: "Codex Native Alpha",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: "openai:chatgpt:id-alpha",
            },
            {
              id: "res-unknown-2",
              label: "Codex Native Unknown",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: null,
            },
          ],
        },
      },
      measurements: {
        "source-native:res-native-1": {
          accountKey: "openai:chatgpt:id-alpha",
          observedAt: currentTime,
          usage: {
            status: "ok",
            accountEmail: "same@example.com",
            planLabel: "Pro",
            windows: [{ label: "Five-hour limit", usedPercent: 50, resetsAt: null, cost: null }],
          },
        },
        "source-native:res-unknown-2": {
          accountKey: null,
          observedAt: currentTime,
          usage: {
            status: "ok",
            accountEmail: "same@example.com",
            planLabel: "Pro",
            windows: [{ label: "Five-hour limit", usedPercent: 50, resetsAt: null, cost: null }],
          },
        },
      },
      piAuth: {
        "openai-codex": {
          access: "valid-token",
          accountId: "id-beta",
          expires: currentTime + 3_600_000,
        },
      },
      piUsageResponse: {
        status: 200,
        body: {
          plan_type: "pro",
          email: "same@example.com",
          rate_limit: {
            primary_window: { used_percent: 50, reset_at: null },
          },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snapshot = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60_000,
    });

    const m = snapshot.machines.find((x: any) => x.id === "host-primary");
    const codexCards = m.providers.filter((p: any) => p.providerId === "codex");
    expect(codexCards).toHaveLength(3);
  });

  // Row 3: Different hosts and server origin -> Pi localhost-only
  it("Scenario 3: Pi is attached strictly to primaryHostId and not copied to remote hosts", async () => {
    const h = setupHarness({
      hosts: [
        { id: "host-primary2", name: "Primary", status: "connected" },
        { id: "host-remote2", name: "Remote2", status: "connected" },
      ],
      primaryHostId: "host-primary2",
      sources: [{ pluginId: "source-native", displayName: "Native Codex" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-primary2",
              label: "Primary Codex",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary2", hostName: "Primary" },
              accountKey: "openai:chatgpt:primary2-acc",
            },
            {
              id: "res-remote2",
              label: "Remote2 Codex",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-remote2", hostName: "Remote2" },
              accountKey: "openai:chatgpt:remote2-acc",
            },
          ],
        },
      },
      measurements: {
        "source-native:res-primary2": {
          accountKey: "openai:chatgpt:primary2-acc",
          observedAt: currentTime,
          usage: { status: "ok", windows: [] },
        },
        "source-native:res-remote2": {
          accountKey: "openai:chatgpt:remote2-acc",
          observedAt: currentTime,
          usage: { status: "ok", windows: [] },
        },
      },
      piAuth: {
        "openai-codex": {
          access: "valid-token",
          accountId: "pi-server-acc",
          expires: currentTime + 3_600_000,
        },
      },
      piUsageResponse: {
        status: 200,
        body: { plan_type: "team", email: "pi@server.com" },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snapshot = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60_000,
    });

    const primary = snapshot.machines.find((x: any) => x.id === "host-primary2");
    const remote2 = snapshot.machines.find((x: any) => x.id === "host-remote2");

    const piCard = primary.providers.find((p: any) => p.id === "codex:pi-team");
    expect(piCard).toBeDefined();
    expect(piCard.accountKey).toBe("openai:chatgpt:pi-server-acc");
    expect(piCard.observedAt).toBeNull();
    expect(remote2.providers.some((p: any) => p.id === "codex:pi-team")).toBe(false);
    expect(remote2.providers).toHaveLength(1);
    expect(remote2.providers[0].id).toBe("source-native:res-remote2");
  });

  // Row 4: Fresh healthy vs stale/error duplicate -> Healthy wins, no summing
  it("Scenario 4: Fresh healthy measurement wins over stale/error candidate with same identity", async () => {
    const sameKey = "openai:chatgpt:duplicate-id";
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-1",
              label: "Codex Resource",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Host" },
              accountKey: sameKey,
            },
          ],
        },
      },
      measurements: {
        "source-native:res-1": {
          accountKey: sameKey,
          observedAt: null,
          usage: { status: "error", message: "Native collection failed" },
        },
      },
      piAuth: {
        "openai-codex": {
          access: "token",
          accountId: "duplicate-id",
          expires: currentTime + 100_000,
        },
      },
      piUsageResponse: {
        status: 200,
        body: {
          plan_type: "team",
          rate_limit: { primary_window: { used_percent: 25, reset_at: null } },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snapshot = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60_000,
    });

    const m = snapshot.machines.find((x: any) => x.id === "host-primary");
    const codexCards = m.providers.filter((p: any) => p.providerId === "codex");
    expect(codexCards).toHaveLength(1);
    expect(codexCards[0].usage.status).toBe("ok");
    expect(codexCards[0].usage.windows[0].usedPercent).toBe(25);
    expect(m.error).toBeNull();
  });

  // Row 5: Identity rotation and cache invalidation
  it("Scenario 5: Pi identity rotation invalidates old cache regardless of TTL", async () => {
    let currentPiAccountId = "acc-first";
    const piUsageBodies: Record<string, any> = {
      "acc-first": {
        plan_type: "plus",
        email: "first@example.com",
        rate_limit: { primary_window: { used_percent: 10 } },
      },
      "acc-second": {
        plan_type: "enterprise",
        email: "second@example.com",
        rate_limit: { primary_window: { used_percent: 90 } },
      },
    };

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: {
        "openai-codex": {
          access: "token-1",
          accountId: currentPiAccountId,
          expires: currentTime + 3_600_000,
        },
      },
      piUsageResponse: () => ({
        status: 200,
        body: piUsageBodies[currentPiAccountId],
      }),
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap1 = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 1_000_000,
    });
    const card1 = snap1.machines[0].providers.find((p: any) => p.providerId === "codex");
    expect(card1.usage.planLabel).toBe("Plus");
    expect(card1.usage.windows[0].usedPercent).toBe(10);

    currentPiAccountId = "acc-second";
    const piDir = path.join(tmpUserHome, ".pi", "agent");
    fs.writeFileSync(
      path.join(piDir, "auth.json"),
      JSON.stringify(
        {
          "openai-codex": {
            access: "token-2",
            accountId: "acc-second",
            expires: currentTime + 3_600_000,
          },
        },
        null,
        2,
      ),
    );

    const snap2 = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 1_000_000,
    });
    const card2 = snap2.machines[0].providers.find((p: any) => p.providerId === "codex");
    expect(card2.usage.planLabel).toBe("Enterprise");
    expect(card2.usage.windows[0].usedPercent).toBe(90);
  });

  // Row 6: Pool error + healthy others -> Local account error, machine.error = null
  it("Scenario 6: Pool account status=error remains local card, machine.error is null", async () => {
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [
        { pluginId: "source-codex", displayName: "Codex" },
        { pluginId: "source-pool", displayName: "Account Pooler" },
      ],
      inventories: {
        "source-codex": {
          resources: [
            {
              id: "res-codex-healthy",
              label: "Healthy Codex Account",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: "openai:chatgpt:healthy-codex",
            },
          ],
        },
        "source-pool": {
          resources: [
            {
              id: "res-pool-disabled",
              label: "Disabled Pool Account",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: "openai:chatgpt:0000bbbb-disabled",
            },
          ],
        },
      },
      measurements: {
        "source-codex:res-codex-healthy": {
          accountKey: "openai:chatgpt:healthy-codex",
          observedAt: currentTime,
          usage: {
            status: "ok",
            planLabel: "Team",
            windows: [{ label: "Five-hour limit", usedPercent: 12, resetsAt: null, cost: null }],
          },
        },
        "source-pool:res-pool-disabled": {
          accountKey: "openai:chatgpt:0000bbbb-disabled",
          observedAt: null,
          usage: {
            status: "error",
            message: "Account disabled in Pooler",
          },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snapshot = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60_000,
    });

    const m = snapshot.machines[0];
    expect(m.error).toBeNull();

    const poolCard = m.providers.find((p: any) => p.id === "source-pool:res-pool-disabled");
    expect(poolCard).toBeDefined();
    expect(poolCard.usage.status).toBe("error");
    expect(poolCard.usage.message).toBe("Account Pooler: Account disabled in Pooler");

    const healthyCard = m.providers.find((p: any) => p.id === "source-codex:res-codex-healthy");
    expect(healthyCard).toBeDefined();
    expect(healthyCard.usage.status).toBe("ok");
  });

  // Row 7: Source transport error + stale data & recovery
  it("Scenario 7: Transport failure keeps last-known data with local warning, recovery clears warning", async () => {
    let failFetch = false;

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-1",
              label: "Codex Stale Resource",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Host" },
              accountKey: "openai:chatgpt:stale-test-acc",
            },
          ],
        },
      },
      measurements: {
        "source-native:res-1": () => {
          if (failFetch) {
            throw new Error("Network connection dropped");
          }
          return {
            accountKey: "openai:chatgpt:stale-test-acc",
            observedAt: currentTime,
            usage: {
              status: "ok",
              planLabel: "Team",
              windows: [{ label: "Five-hour limit", usedPercent: 33, resetsAt: null, cost: null }],
            },
          };
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap1 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });
    const card1 = snap1.machines[0].providers[0];
    expect(card1.usage.status).toBe("ok");
    expect(card1.warning).toBeNull();
    expect(snap1.machines[0].error).toBeNull();

    failFetch = true;
    const snap2 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });
    const card2 = snap2.machines[0].providers[0];
    expect(card2.usage.status).toBe("ok");
    expect(card2.usage.windows[0].usedPercent).toBe(33);
    expect(card2.warning).toBe("Usage could not be refreshed. Showing last known data.");
    expect(snap2.machines[0].error).toBeNull();

    failFetch = false;
    const snap3 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });
    const card3 = snap3.machines[0].providers[0];
    expect(card3.usage.status).toBe("ok");
    expect(card3.warning).toBeNull();
  });

  // Coordinator Feedback 1: Switching provider tabs preserves all cached provider cards
  it("Coordinator 1: Switching provider tabs preserves all cached provider cards", async () => {
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [
        { pluginId: "source-codex", displayName: "Codex" },
        { pluginId: "source-claude", displayName: "Claude" },
      ],
      inventories: {
        "source-codex": {
          resources: [
            {
              id: "res-codex",
              label: "Codex Resource",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Host" },
              accountKey: "openai:chatgpt:codex-1",
            },
          ],
        },
        "source-claude": {
          resources: [
            {
              id: "res-claude",
              label: "Claude Resource",
              providerId: "claude-code",
              scope: { kind: "host", hostId: "host-primary", hostName: "Host" },
              accountKey: "claude:acc-1",
            },
          ],
        },
      },
      measurements: {
        "source-codex:res-codex": {
          accountKey: "openai:chatgpt:codex-1",
          observedAt: currentTime,
          usage: { status: "ok", windows: [] },
        },
        "source-claude:res-claude": {
          accountKey: "claude:acc-1",
          observedAt: currentTime,
          usage: { status: "ok", windows: [] },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snapAll = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });
    expect(snapAll.machines[0].providers.some((p: any) => p.providerId === "codex")).toBe(true);
    expect(snapAll.machines[0].providers.some((p: any) => p.providerId === "claude-code")).toBe(true);

    const snapCodexOnly = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: "codex",
      maxAgeMs: 60000,
    });
    expect(snapCodexOnly.machines[0].providers.some((p: any) => p.providerId === "codex")).toBe(true);
    expect(snapCodexOnly.machines[0].providers.some((p: any) => p.providerId === "claude-code")).toBe(true);
  });

  // Coordinator Feedback 2 (PLUG-411): agy accounts live only on the server
  // host — attaching them to remote machines would duplicate local accounts.
  it("Coordinator 2: AGY accounts attach strictly to primaryHostId, not remote hosts", async () => {
    const agyDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts", "user@example.com", ".gemini", "antigravity-cli");
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, "antigravity-oauth-token"), "mock-token");

    const h = setupHarness({
      hosts: [
        { id: "host-1", name: "Host 1", status: "connected" },
        { id: "host-2", name: "Host 2", status: "connected" },
      ],
      primaryHostId: "host-1",
      sources: [],
      inventories: {},
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });

    const host1Agy = snap.machines.find((m: any) => m.id === "host-1").providers.filter((p: any) => p.providerId === "agy");
    const host2Agy = snap.machines.find((m: any) => m.id === "host-2").providers.filter((p: any) => p.providerId === "agy");
    expect(host1Agy).toHaveLength(1);
    expect(host2Agy).toHaveLength(0);
  });

  // Coordinator Feedback 3: Pi transport failure persists warning, observedAt kept, recovery clears
  it("Coordinator 3: Pi transport failure persists warning state across reads and recovery clears it", async () => {
    let piFails = false;

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: {
        "openai-codex": {
          access: "valid-token",
          accountId: "pi-persist-acc",
          expires: currentTime + 3_600_000,
        },
      },
      piUsageResponse: () => {
        if (piFails) {
          return { status: 500, body: { error: "Internal Server Error" } };
        }
        return {
          status: 200,
          body: {
            plan_type: "team",
            rate_limit: { primary_window: { used_percent: 20 } },
          },
        };
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap1 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });
    const card1 = snap1.machines[0].providers.find((p: any) => p.providerId === "codex");
    expect(card1.usage.status).toBe("ok");
    expect(card1.warning).toBeNull();

    piFails = true;
    const snap2 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });
    const card2 = snap2.machines[0].providers.find((p: any) => p.providerId === "codex");
    expect(card2.usage.status).toBe("ok");
    expect(card2.warning).toBe("Usage could not be refreshed. Showing last known data.");

    const snap3 = await h.registeredRpc.getUsage({ force: false, machineIds: null, providerId: null, maxAgeMs: 60000 });
    const card3 = snap3.machines[0].providers.find((p: any) => p.providerId === "codex");
    expect(card3.usage.status).toBe("ok");
    expect(card3.warning).toBe("Usage could not be refreshed. Showing last known data.");

    piFails = false;
    const snap4 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });
    const card4 = snap4.machines[0].providers.find((p: any) => p.providerId === "codex");
    expect(card4.usage.status).toBe("ok");
    expect(card4.warning).toBeNull();
  });

  // Coordinator Feedback 3: Refreshed token changes request scope and request header
  it("Coordinator 3: Refreshed token changes request scope and canonical identity matches header", async () => {
    let capturedHeaderAccountId: string | null = null;
    const claims = {
      "https://api.openai.com/auth": {
        chatgpt_account_id: "scope-changed-acc",
        chatgpt_plan_type: "team",
      },
    };
    const b64Claims = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const fakeToken = `h.${b64Claims}.s`;

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: {
        "openai-codex": {
          access: "old-token",
          accountId: "old-initial-acc",
          expires: currentTime - 1000,
        },
      },
      piRunner: (cmd, args) => {
        if (cmd === "pi" && args.includes("print-bearer-token")) {
          return fakeToken;
        }
        throw new Error("unexpected runner call");
      },
    });

    h.mockFetch.mockImplementation(async (_url: any, init?: any) => {
      capturedHeaderAccountId = init?.headers?.["chatgpt-account-id"];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: "team",
          rate_limit: { primary_window: { used_percent: 10 } },
        }),
      } as any;
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });

    expect(capturedHeaderAccountId).toBe("scope-changed-acc");
    const card = snap.machines[0].providers[0];
    expect(card.usage.status).toBe("ok");
    expect(card.usage.planLabel).toBe("Team");
  });

  // Coordinator Feedback 5: Inventory source errors and valid account error formatting
  it("Coordinator 5: Inventory source.error does not infect other hosts; signed with source name", async () => {
    const h = setupHarness({
      hosts: [
        { id: "host-primary", name: "Primary Host", status: "connected" },
      ],
      primaryHostId: "host-primary",
      sources: [
        { pluginId: "source-healthy", displayName: "Healthy Plugin" },
        { pluginId: "source-broken-empty", displayName: "Broken Empty Plugin" },
        { pluginId: "source-broken-known", displayName: "Broken Known Plugin" },
      ],
      inventories: {
        "source-healthy": {
          resources: [
            {
              id: "res-healthy",
              label: "Healthy Resource",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary Host" },
              accountKey: "openai:chatgpt:healthy-1",
            },
          ],
        },
        "source-broken-empty": {
          error: "Empty inventory could not be listed.",
          resources: [],
        },
        "source-broken-known": {
          error: null,
          resources: [
            {
              id: "res-known",
              label: "Known Resource",
              providerId: "claude-code",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary Host" },
              accountKey: "claude:known-1",
            },
          ],
        },
      },
      measurements: {
        "source-healthy:res-healthy": {
          accountKey: "openai:chatgpt:healthy-1",
          observedAt: currentTime,
          usage: { status: "ok", windows: [] },
        },
        "source-broken-known:res-known": {
          accountKey: "claude:known-1",
          observedAt: currentTime,
          usage: { status: "ok", windows: [] },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });

    h.inventoryMap.get("source-broken-known")!.error = "Known inventory refresh failed.";
    const snap = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 });

    const primary = snap.machines.find((m: any) => m.id === "host-primary");
    expect(primary.error).toBeNull();

    const knownCard = primary.providers.find((p: any) => p.id === "source-broken-known:res-known");
    expect(knownCard.warning).toContain("Broken Known Plugin");

    const emptySourceGroup = snap.machines.find((m: any) => m.id === "source:source-broken-empty");
    expect(emptySourceGroup).toBeDefined();
    expect(emptySourceGroup.error).toContain("Broken Empty Plugin");
  });

  // Coordinator Feedback 5: Valid account error is signed with source name
  it("Coordinator 5: Valid account error card is signed with source name", async () => {
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-pool", displayName: "Account Pooler" }],
      inventories: {
        "source-pool": {
          resources: [
            {
              id: "res-pool",
              label: "Pool Resource",
              providerId: "codex",
              scope: { kind: "host", hostId: "host-primary", hostName: "Host" },
              accountKey: "openai:chatgpt:pool-err",
            },
          ],
        },
      },
      measurements: {
        "source-pool:res-pool": {
          accountKey: "openai:chatgpt:pool-err",
          observedAt: null,
          usage: { status: "error", message: "Account disabled" },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap = await h.registeredRpc.getUsage({ force: false, machineIds: null, providerId: null, maxAgeMs: 60000 });
    const card = snap.machines[0].providers[0];
    expect(card.usage.status).toBe("error");
    expect(card.usage.message).toBe("Account Pooler: Account disabled");
    expect(snap.machines[0].error).toBeNull();
  });

  // Pi absence / unauthenticated without accountId or access token / 401 expired
  it("Contract: Pi absence produces no resource; missing accountId or access token produces unauthenticated card without HTTP request; 401 returns expired", async () => {
    const hAbsence = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: undefined,
    });
    await providerUsagePlugin(hAbsence.bb, hAbsence.collectorOpts);
    const snapAbsence = await hAbsence.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });
    expect(snapAbsence.machines[0].providers).toHaveLength(0);

    const hNoAcc = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: {
        "openai-codex": {
          access: "token-without-acc-id",
          accountId: "",
          expires: currentTime + 3_600_000,
        },
      },
    });
    await providerUsagePlugin(hNoAcc.bb, hNoAcc.collectorOpts);
    const snapNoAcc = await hNoAcc.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });
    const cardNoAcc = snapNoAcc.machines[0].providers[0];
    expect(cardNoAcc.usage.status).toBe("unauthenticated");
    expect(hNoAcc.mockFetch).not.toHaveBeenCalled();

    const hNoToken = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: {
        "openai-codex": {
          access: "",
          accountId: "acc-with-empty-token",
          expires: currentTime + 3_600_000,
        },
      },
    });
    await providerUsagePlugin(hNoToken.bb, hNoToken.collectorOpts);
    const snapNoToken = await hNoToken.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });
    const cardNoToken = snapNoToken.machines[0].providers[0];
    expect(cardNoToken.usage.status).toBe("unauthenticated");
    expect(hNoToken.mockFetch).not.toHaveBeenCalled();

    const hExpired = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      piAuth: {
        "openai-codex": {
          access: "expired-token",
          accountId: "acc-exp-123",
          expires: currentTime + 3_600_000,
        },
      },
      piUsageResponse: {
        status: 401,
        body: { error: "Unauthorized" },
      },
    });
    await providerUsagePlugin(hExpired.bb, hExpired.collectorOpts);
    const snapExpired = await hExpired.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });
    const cardExpired = snapExpired.machines[0].providers[0];
    expect(cardExpired.usage.status).toBe("expired");
    expect(cardExpired.warning).toBeNull();
  });

  // Factory DI before prewarm: createProviderUsagePlugin
  it("Contract: createProviderUsagePlugin factory accepts DI before prewarm", async () => {
    const customHome = tmpUserHome;
    const pluginFactory = createProviderUsagePlugin({
      userHome: customHome,
      prewarm: false,
    });

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Host", status: "connected" }],
      primaryHostId: "host-primary",
    });

    await pluginFactory(h.bb);
    expect(h.registeredRpc.getUsage).toBeDefined();

    const snap = await h.registeredRpc.getUsage({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 60000,
    });
    expect(snap.machines).toBeDefined();
    expect(snap.machines).toHaveLength(1);
  });

  // Spec §6.1-6.2: usage-pro never calls Google itself. A lying
  // acp_token.json fixture must not cause a single network call (injected or
  // global fetch) and no acp-antigravity card is synthesized on any host.
  it("Spec 6.1-6.2: lying acp_token.json causes no network call and no acp-antigravity card", async () => {
    const h = setupHarness({
      hosts: [
        { id: "host-primary", name: "Primary", status: "connected" },
        { id: "host-remote", name: "Remote", status: "connected" },
      ],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [
        { id: "agy", displayName: "Antigravity", logoUrl: null },
        { id: "acp-antigravity", displayName: "Google Antigravity", logoUrl: null },
      ],
      antigravityProfile: {
        client_id: "cid", client_secret: "cs",
        refresh_token: "rt", project_id: "proj-1",
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });

    expect(h.mockFetch).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    for (const machine of snap.machines) {
      expect(
        machine.providers.filter((p: any) => p.providerId === "acp-antigravity"),
      ).toHaveLength(0);
    }
  });

  // Spec §6.5: usage-pro never requests or renders any acp-* resource a
  // source plugin might offer.
  it("Spec 6.5: acp-antigravity resource from a source plugin is neither fetched nor rendered", async () => {
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-acp", displayName: "ACP Source" }],
      inventories: {
        "source-acp": {
          resources: [
            {
              id: "res-acp-1",
              label: "ACP Antigravity Usage",
              providerId: "acp-antigravity",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: null,
            },
          ],
        },
      },
      providers: [
        { id: "agy", displayName: "Antigravity", logoUrl: null },
        { id: "acp-antigravity", displayName: "Google Antigravity", logoUrl: null },
      ],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });

    expect(h.rpcCalls.filter((c) => c.method === usageFetchMethod)).toHaveLength(0);
    const primary = snap.machines.find((m: any) => m.id === "host-primary");
    expect(
      primary.providers.filter((p: any) => p.providerId.startsWith("acp-")),
    ).toHaveLength(0);
  });

  // Spec §6.3–6.4: a pool account parked at priority 0 stays on the agy tab
  // labelled "Out of rotation"; it is spawned only on explicit force refresh.
  it("Spec 6.3-6.4: parked pool account shows 'Out of rotation' and polls only on force", async () => {
    const cjsFs = createRequire(import.meta.url)("node:fs") as typeof fs;
    const readSpy = vi.spyOn(cjsFs, "readFileSync");
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    for (const label of ["user-a@example.com", "other@example.com"]) {
      const dir = path.join(baseDir, label, ".gemini", "antigravity-cli");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");
    }
    fs.writeFileSync(
      path.join(baseDir, "..", "accounts-state.json"),
      JSON.stringify({ accounts: {
        "user-a@example.com": { priority: 0 },
        "other@example.com": { priority: 1 },
      } }),
    );

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60000,
    });

    const primary = snap.machines.find((m: any) => m.id === "host-primary");
    const agyCards = primary.providers.filter((p: any) => p.providerId === "agy");
    const parkedCard = agyCards.find((p: any) => p.accountLabel === "user-a@example.com");
    expect(parkedCard).toBeDefined();
    expect(parkedCard.usage.status).toBe("ok");
    expect(parkedCard.usage.planLabel).toBe("Out of rotation");
    expect(parkedCard.usage.windows).toHaveLength(0);
    expect(parkedCard.accountKey).toBeNull();
    expect(parkedCard.observedAt).toBeNull();
    expect(agyCards.some((p: any) => p.accountLabel === "other@example.com")).toBe(true);
    expect(agyCards.every((p: any) => p.accountKey === null && p.observedAt === null)).toBe(true);

    // The token file decides inclusion by existence only; it is never read.
    expect(
      readSpy.mock.calls.filter(
        (call) => String(call[0]).endsWith("antigravity-oauth-token"),
      ),
    ).toHaveLength(0);

    // Without force the parked account is never spawned; the rotating one is.
    const spawnedHomes = h.mockSpawn.mock.calls.map((call: any) => call[2]?.env?.HOME);
    expect(spawnedHomes).toEqual([path.join(baseDir, "other@example.com")]);

    h.mockSpawn.mockClear();
    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    const parkedCalls = h.mockSpawn.mock.calls.filter(
      (call: any) => call[2]?.env?.HOME === path.join(baseDir, "user-a@example.com"));
    expect(parkedCalls).toHaveLength(1);
    expect(parkedCalls[0][1]).toEqual(["--output-format", "json", "-p", "/usage"]);

    const parkedAfter = snap2.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === "user-a@example.com");
    expect(parkedAfter.usage.planLabel).toBe("Out of rotation");
  });

  // Spec §6.3: the marker is stamped at read time. An account polled while
  // rotating, then parked, serves cached windows under "Out of rotation"
  // with no agy launch; unparked, it shows the polled label again.
  it("Spec 6.3: account parked after polling keeps cached windows under 'Out of rotation'", async () => {
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    const statePath = path.join(baseDir, "..", "accounts-state.json");
    const label = "rotated@example.com";
    const dir = path.join(baseDir, label, ".gemini", "antigravity-cli");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");
    fs.writeFileSync(statePath, JSON.stringify({ accounts: { [label]: { priority: 1 } } }));

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapPolled = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    const polledCard = snapPolled.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === label);
    expect(polledCard.usage.planLabel).toBe("Direct");
    expect(polledCard.usage.windows.length).toBeGreaterThan(0);

    fs.writeFileSync(statePath, JSON.stringify({ accounts: { [label]: { priority: 0 } } }));
    h.mockSpawn.mockClear();
    const snapParked = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60000,
    });
    const parkedCard = snapParked.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === label);
    expect(parkedCard.usage.planLabel).toBe("Out of rotation");
    expect(parkedCard.usage.windows.length).toBeGreaterThan(0);
    expect(h.mockSpawn).not.toHaveBeenCalled();

    fs.writeFileSync(statePath, JSON.stringify({ accounts: { [label]: { priority: 1 } } }));
    const snapBack = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60000,
    });
    const backCard = snapBack.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === label);
    expect(backCard.usage.planLabel).toBe("Direct");
    expect(h.mockSpawn).not.toHaveBeenCalled();
  });

  // Spec §6 п.4а (ревизия 3.2): an account with any parkedReason is never
  // polled — not in the background, not on stale cache, not on force. The
  // tab shows "Parked: <reason>" with cached (or empty) windows.
  it("Spec 6.4a: parkedReason account is never polled, even on force", async () => {
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    const statePath = path.join(baseDir, "..", "accounts-state.json");
    const label = "needs-verify@example.com";
    const parkedHome = path.join(baseDir, label);
    for (const l of [label, "other@example.com"]) {
      const dir = path.join(baseDir, l, ".gemini", "antigravity-cli");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");
    }
    fs.writeFileSync(statePath, JSON.stringify({ accounts: {
      [label]: { priority: 5 },
      "other@example.com": { priority: 1 },
    } }));

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapPolled = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    const polledCard = snapPolled.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === label);
    expect(polledCard.usage.planLabel).toBe("Direct");
    expect(polledCard.usage.windows.length).toBeGreaterThan(0);

    // Park the account: cached windows stay, label becomes "Parked: …",
    // and no agy launch happens — not even on an explicit force refresh.
    fs.writeFileSync(statePath, JSON.stringify({ accounts: {
      [label]: { priority: 5, parkedReason: "validation-required" },
      "other@example.com": { priority: 1 },
    } }));
    // Age every cached entry past the TTL: without the parkedReason skip
    // the stale cache would respawn agy on the parked account here.
    currentTime += 600_000;
    h.mockSpawn.mockClear();
    const snapParked = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60000,
    });
    const parkedCard = snapParked.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === label);
    expect(parkedCard.usage.status).toBe("ok");
    expect(parkedCard.usage.planLabel).toBe("Parked: validation-required");
    expect(parkedCard.usage.windows.length).toBeGreaterThan(0);
    expect(h.mockSpawn.mock.calls.filter(
      (call: any) => call[2]?.env?.HOME === parkedHome)).toHaveLength(0);

    h.mockSpawn.mockClear();
    const snapForce = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    expect(h.mockSpawn.mock.calls.filter(
      (call: any) => call[2]?.env?.HOME === parkedHome)).toHaveLength(0);
    // The rotating sibling is still refreshed on force.
    expect(h.mockSpawn.mock.calls.some(
      (call: any) => call[2]?.env?.HOME === path.join(baseDir, "other@example.com"))).toBe(true);
    const parkedAfterForce = snapForce.machines[0].providers
      .find((p: any) => p.providerId === "agy" && p.accountLabel === label);
    expect(parkedAfterForce.usage.planLabel).toBe("Parked: validation-required");
  });

  // Spec §6.4: a parked account is not spawned when its cache goes stale nor
  // when thread.idle resets every entry's loadedAt.
  it("Spec 6.4: parked account is not spawned on stale cache or thread.idle", async () => {
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    for (const label of ["parked@example.com", "active@example.com"]) {
      const dir = path.join(baseDir, label, ".gemini", "antigravity-cli");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");
    }
    fs.writeFileSync(
      path.join(baseDir, "..", "accounts-state.json"),
      JSON.stringify({ accounts: {
        "parked@example.com": { priority: 0 },
        "active@example.com": { priority: 1 },
      } }),
    );

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });

    // Stale cache (>= 60 min): only the rotating account respawns.
    currentTime += 60 * 60_000;
    h.mockSpawn.mockClear();
    await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    expect(h.mockSpawn.mock.calls.map((call: any) => call[2]?.env?.HOME))
      .toEqual([path.join(baseDir, "active@example.com")]);

    // thread.idle for agy marks rotating account dirty; after >= 3 min
    // only the rotating account launches, parked account stays untouched.
    await h.fakeHost.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: "thread-agy-1", providerId: "agy" },
    } as any);
    currentTime += 3 * 60_000;
    h.mockSpawn.mockClear();
    await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    expect(h.mockSpawn.mock.calls.map((call: any) => call[2]?.env?.HOME))
      .toEqual([path.join(baseDir, "active@example.com")]);
  });

  // Frontend regression: app.bundle.js client schema and card warning renderer
  it("Frontend: app.bundle.js client schema supports optional warning and card renderer displays it", () => {
    const bundlePath = path.resolve(__dirname, "app.bundle.js");
    const bundleContent = fs.readFileSync(bundlePath, "utf8");

    // Im schema in app.bundle.js includes warning: x.optional(x.nullable(P))
    expect(bundleContent).toContain("warning:x.optional(x.nullable(P))");

    // Xm card renderer displays warning in amber styling above card content
    expect(bundleContent).toContain('text-2xs text-amber-500 mb-1 leading-tight');

    // Popover must not duplicate the hideClaudeModels toggle at the bottom of the agy tab
    // (the toggle lives in Settings only).
    expect(bundleContent).not.toContain("Claude отображается");
    expect(bundleContent).not.toContain("Claude скрыт");
    expect(bundleContent).toContain('id:"hide-claude-chk"');
  });

  // §9: Google AI Ultra signed in through Pi is a separate card of the agy tab.
  it("Spec 9: Pi Ultra allowance joins the Google tab as its own card without direct Google calls", async () => {
    const piDir = path.join(tmpUserHome, ".pi", "agent");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, "auth.json"), JSON.stringify({ "google-ai-ultra": { type: "oauth" } }));
    let piRuns = 0;
    const h = setupHarness({
      hosts: [
        { id: "host-1", name: "Primary", status: "connected" },
        { id: "host-2", name: "Remote", status: "connected" },
      ],
      primaryHostId: "host-1",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
      spawnRunner: (_bin: string, args: string[]) => {
        if (args.includes("/bb-ultra-usage")) piRuns++;
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => {
          proc.stdout.emit("data", 'BB_PI_ULTRA_USAGE {"remainingPercentage":90,"resetTime":"2027-01-01T08:00:00Z"}\n');
          proc.emit("close", 0);
        }, 1);
        return proc;
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "agy", maxAgeMs: 60_000,
    });
    const cards = (id: string) =>
      snap.machines.find((m: any) => m.id === id).providers.filter((p: any) => p.id === "agy:pi-ultra");
    expect(cards("host-2")).toHaveLength(0);
    expect(cards("host-1")).toHaveLength(1);
    expect(cards("host-1")[0]).toMatchObject({
      providerId: "agy",
      accountLabel: "Google AI Ultra через Pi",
      warning: null,
      usage: { status: "ok", planLabel: "Ultra", windows: [{ label: "Месячный лимит", usedPercent: 10 }] },
    });
    // The card survives a refresh scoped to another tab.
    const scoped = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    expect(scoped.machines[0].providers.some((p: any) => p.id === "agy:pi-ultra")).toBe(true);
    // Thread events do not drop the cache, so Pi is not started again (§9 п. 4).
    for (const event of ["thread.idle", "thread.failed"] as const) {
      await h.fakeHost.harness.behavior.emitThreadEvent(event, {} as any);
      const again = await h.registeredRpc.getUsage({
        force: false, machineIds: null, providerId: "agy", maxAgeMs: 0,
      });
      expect(again.machines[0].providers.some((p: any) => p.id === "agy:pi-ultra")).toBe(true);
    }
    expect(piRuns).toBe(1);
  });

  // PLUG-290: Gemini Web (Argon) section — quotas from accounts-usage.json
  function writeArgonUsageFile(body: unknown) {
    const dir = path.join(tmpUserHome, ".bb", "plugins", "provider-argon");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "accounts-usage.json"),
      typeof body === "string" ? body : JSON.stringify(body),
    );
  }

  function argonCards(snapshot: any) {
    const primary = snapshot.machines.find((m: any) => m.id === "host-primary");
    return primary.providers.filter((p: any) => p.providerId === "acp-argon");
  }

  const argonBaseCfg = () => ({
    hosts: [{ id: "host-primary", name: "Primary Server", status: "connected" as const }],
    primaryHostId: "host-primary",
    sources: [] as { pluginId: string; displayName?: string }[],
    inventories: {},
    providers: [{ id: "acp-argon", displayName: "Gemini (Argon)", logoUrl: null }],
  });

  it("PLUG-290: Argon accounts render daily/weekly windows, tier and data age", async () => {
    writeArgonUsageFile({
      accounts: {
        work: {
          daily: { percent: 25, resetEpochSec: Math.floor((currentTime + 3_600_000) / 1000) },
          weekly: { percent: 60, resetEpochSec: Math.floor((currentTime + 86_400_000) / 1000) },
          tier: "ultra",
          updatedAt: currentTime - 5 * 60_000,
          stale: false,
        },
        home: {
          daily: null,
          weekly: { percent: 90, resetEpochSec: Math.floor((currentTime + 86_400_000) / 1000) },
          tier: "pro",
          updatedAt: currentTime - 60_000,
          stale: false,
        },
      },
    });

    const h = setupHarness(argonBaseCfg());
    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapshot = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60_000,
    });

    const cards = argonCards(snapshot);
    expect(cards).toHaveLength(2);

    const work = cards.find((c: any) => c.id === "acp-argon:work");
    expect(work.displayName).toBe("Gemini Web (Argon)");
    expect(work.accountLabel).toBe("work · обновлено 5 мин назад");
    expect(work.usage.status).toBe("ok");
    expect(work.usage.planLabel).toBe("Ultra");
    expect(work.usage.accountEmail).toBeNull();
    expect(work.warning).toBeNull();
    expect(work.accountKey).toBeNull();
    expect(work.observedAt).toBeNull();
    expect(work.usage.windows.map((w: any) => w.label)).toEqual(["Gemini 5h", "Gemini Weekly"]);
    expect(work.usage.windows[0].usedPercent).toBe(25);
    expect(work.usage.windows[0].resetsAt).toBe(new Date(currentTime + 3_600_000).toISOString());
    expect(work.usage.windows[1].usedPercent).toBe(60);

    const home = cards.find((c: any) => c.id === "acp-argon:home");
    expect(home.accountLabel).toBe("home · обновлено 1 мин назад");
    expect(home.usage.planLabel).toBe("Pro");
    expect(home.usage.windows.map((w: any) => w.label)).toEqual(["Gemini Weekly"]);
    expect(home.warning).toBeNull();
  });

  it("PLUG-290: section stays hidden without the file or on a broken file", async () => {
    const h = setupHarness(argonBaseCfg());
    await providerUsagePlugin(h.bb, h.collectorOpts);
    let snapshot = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60_000,
    });
    expect(argonCards(snapshot)).toHaveLength(0);

    writeArgonUsageFile("{ broken json");
    snapshot = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: null, maxAgeMs: 0,
    });
    expect(argonCards(snapshot)).toHaveLength(0);
    expect(snapshot.machines[0].error).toBeNull();
  });

  it("PLUG-290: data older than 30 minutes is marked stale", async () => {
    writeArgonUsageFile({
      accounts: {
        stale1: {
          daily: { percent: 10, resetEpochSec: Math.floor((currentTime + 3_600_000) / 1000) },
          weekly: null,
          tier: "pro",
          updatedAt: currentTime - 45 * 60_000,
          stale: false,
        },
      },
    });

    const h = setupHarness(argonBaseCfg());
    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapshot = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60_000,
    });

    const cards = argonCards(snapshot);
    expect(cards).toHaveLength(1);
    expect(cards[0].accountLabel).toBe("stale1");
    expect(cards[0].warning).toBe("Данные устарели — обновлено 45 мин назад");
    expect(cards[0].usage.accountEmail).toBeNull();
    expect(cards[0].usage.windows.map((w: any) => w.label)).toEqual(["Gemini 5h"]);
  });

  it("PLUG-290: providerId=acp-argon request returns the section alone", async () => {
    writeArgonUsageFile({
      accounts: {
        work: {
          daily: { percent: 25, resetEpochSec: Math.floor((currentTime + 3_600_000) / 1000) },
          weekly: null,
          tier: "ultra",
          updatedAt: currentTime - 60_000,
          stale: false,
        },
      },
    });

    const h = setupHarness(argonBaseCfg());
    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapshot = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "acp-argon", maxAgeMs: 60_000,
    });
    expect(argonCards(snapshot)).toHaveLength(1);
  });

  it("PLUG-290: request scoped to another provider still returns the section", async () => {
    writeArgonUsageFile({
      accounts: {
        work: {
          daily: { percent: 25, resetEpochSec: Math.floor((currentTime + 3_600_000) / 1000) },
          weekly: null,
          tier: "ultra",
          updatedAt: currentTime - 60_000,
          stale: false,
        },
      },
    });

    const h = setupHarness(argonBaseCfg());
    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapshot = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    expect(argonCards(snapshot)).toHaveLength(1);
  });

  // PLUG-411: usageMachineSchema grew `server`/`updatedAtMs`; a disconnected
  // host answers from the per-machine snapshot cache with the stale stamp.
  it("PLUG-411: machines carry server flag and updatedAtMs; offline host serves cached providers", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
      { id: "host-2", name: "Worker", status: "connected" },
    ];
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-h1", label: "H1 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
            },
            {
              id: "res-h2", label: "H2 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-2", hostName: "Worker" },
            },
          ],
        },
      },
      measurements: {
        "source-native:res-h1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
        },
        "source-native:res-h2": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 20 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const online = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1 = online.machines.find((m: any) => m.id === "host-1");
    const m2 = online.machines.find((m: any) => m.id === "host-2");
    expect(m1.server).toBe(true);
    expect(m2.server).toBe(false);
    expect(m1.updatedAtMs).toBe(currentTime);
    expect(m2.updatedAtMs).toBe(currentTime);
    const remoteCards = m2.providers.filter((p: any) => p.providerId === "codex");
    expect(remoteCards.length).toBeGreaterThan(0);

    // Host-2 drops; the next snapshot keeps its last known providers and the
    // stale updatedAtMs while host-1 refreshes to the new clock.
    hosts[1].status = "disconnected";
    currentTime += 10 * 60_000;

    const offline = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const off2 = offline.machines.find((m: any) => m.id === "host-2");
    const on1 = offline.machines.find((m: any) => m.id === "host-1");
    expect(off2.status).toBe("disconnected");
    expect(off2.updatedAtMs).toBe(m2.updatedAtMs);
    expect(off2.providers.filter((p: any) => p.providerId === "codex")).toHaveLength(remoteCards.length);
    expect(on1.status).toBe("connected");
    expect(on1.updatedAtMs).toBe(currentTime);
  });

  // PLUG-411: providers.list is narrowed by hostId only for a single-machine
  // request — the all-machines call needs metadata from every host.
  it("PLUG-411: providers.list gets hostId only when exactly one host is requested", async () => {
    const h = setupHarness({
      hosts: [
        { id: "host-1", name: "Primary", status: "connected" },
        { id: "host-2", name: "Worker", status: "connected" },
      ],
      primaryHostId: "host-1",
      sources: [],
      inventories: {},
      measurements: {},
    });
    const listCalls: any[] = [];
    h.fakeHost.harness.sdk.stub("providers.list", async (args: any) => {
      listCalls.push(args);
      return [];
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    await h.registeredRpc.getUsage({
      force: false, machineIds: ["host-1"], providerId: "codex", maxAgeMs: 60_000,
    });
    await h.registeredRpc.getUsage({
      force: false, machineIds: ["host-1", "host-2"], providerId: "codex", maxAgeMs: 60_000,
    });
    await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });

    expect(listCalls[0]).toEqual({ hostId: "host-1" });
    expect(listCalls[1]).toEqual({});
    expect(listCalls[2]).toEqual({});
  });

  // PLUG-411: a failing measurement on one machine leaves the other machine's
  // cards intact — errors stay inside their own account entry.
  it("PLUG-411: one machine's measurement error does not break other machines", async () => {
    const h = setupHarness({
      hosts: [
        { id: "host-1", name: "Primary", status: "connected" },
        { id: "host-2", name: "Worker", status: "connected" },
      ],
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-h1", label: "H1 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
            },
            {
              id: "res-h2", label: "H2 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-2", hostName: "Worker" },
            },
          ],
        },
      },
      measurements: {
        "source-native:res-h1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
        },
        "source-native:res-h2": {
          usage: { status: "error", message: "agent died" },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1 = snap.machines.find((m: any) => m.id === "host-1");
    const m2 = snap.machines.find((m: any) => m.id === "host-2");
    expect(m1.providers.find((p: any) => p.providerId === "codex").usage.status).toBe("ok");
    const bad = m2.providers.find((p: any) => p.providerId === "codex");
    expect(bad.usage.status).toBe("error");
    expect(m1.error).toBeNull();
    expect(m2.error).toBeNull();
  });

  // PLUG-411: SWR cache hit (request within maxAgeMs without force) preserves
  // updatedAtMs without shifting it forward to the query timestamp.
  it("PLUG-411: SWR cache hit does not shift updatedAtMs forward", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
      { id: "host-2", name: "Worker", status: "connected" },
    ];
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-h1", label: "H1 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
            },
          ],
        },
      },
      measurements: {
        "source-native:res-h1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const first = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1First = first.machines.find((m: any) => m.id === "host-1");
    expect(m1First.updatedAtMs).toBe(currentTime);

    // Advance clock within SWR window (maxAgeMs: 60_000)
    currentTime += 25_000;
    const second = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1Second = second.machines.find((m: any) => m.id === "host-1");
    // Must remain the original timestamp, not currentTime + 25_000
    expect(m1Second.updatedAtMs).toBe(m1First.updatedAtMs);

    // Force refresh advances updatedAtMs
    currentTime += 10_000;
    const third = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m1Third = third.machines.find((m: any) => m.id === "host-1");
    expect(m1Third.updatedAtMs).toBe(currentTime);
  });

  // PLUG-411: failed refresh returning cached ok with warning does not advance updatedAtMs
  it("PLUG-411: failed refresh returning cached ok with warning does not advance updatedAtMs", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
    ];
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-h1", label: "H1 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
            },
          ],
        },
      },
      measurements: {
        "source-native:res-h1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 15 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap1 = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1 = snap1.machines.find((m: any) => m.id === "host-1");
    expect(m1.updatedAtMs).toBe(currentTime);
    const initialUpdatedAt = m1.updatedAtMs;

    // Advance clock, make next fetch throw an error
    currentTime += 30_000;
    h.measurementMap.set("source-native:res-h1", () => {
      throw new Error("network down");
    });

    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m1After = snap2.machines.find((m: any) => m.id === "host-1");
    // Provider returns cached ok with warning
    expect(m1After.providers[0].usage.status).toBe("ok");
    expect(m1After.providers[0].warning).toContain("Usage could not be refreshed");
    // updatedAtMs must NOT advance to currentTime (30_000 later)
    expect(m1After.updatedAtMs).toBe(initialUpdatedAt);
  });

  // PLUG-411: temporary vanishing of resource from listResources preserves cached providers
  // within TTL with stale warning, but evicts them after TTL.
  it("PLUG-411: temporary disappearance of resource from listResources preserves cached providers", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
    ];
    const inventory = {
      resources: [
        {
          id: "res-h1", label: "H1 Codex", providerId: "codex",
          scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
        },
      ],
    };
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: { "source-native": inventory },
      measurements: {
        "source-native:res-h1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 15 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const snap1 = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1 = snap1.machines.find((m: any) => m.id === "host-1");
    expect(m1.providers.filter((p: any) => p.providerId === "codex")).toHaveLength(1);
    const initialUpdatedAt = m1.updatedAtMs;

    // Resource transiently disappears from listResources
    inventory.resources = [];
    currentTime += 70_000;

    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m1After = snap2.machines.find((m: any) => m.id === "host-1");
    // Cached providers and updatedAtMs are preserved within TTL, marked with warning
    expect(m1After.providers.filter((p: any) => p.providerId === "codex")).toHaveLength(1);
    expect(m1After.providers[0].warning).toBe("Данные устарели");
    expect(m1After.updatedAtMs).toBe(initialUpdatedAt);

    // After TTL (300_000 ms) expires, provider is evicted
    currentTime += 300_000;
    const snap3 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m1Expired = snap3.machines.find((m: any) => m.id === "host-1");
    expect(m1Expired.providers.filter((p: any) => p.providerId === "codex")).toHaveLength(0);
  });

  // PLUG-411 audit (goes 12–14 blocker): a vanished provider must be evicted by
  // ITS OWN TTL, not by the machine snapshot's. A fresh answer from one
  // provider keeps refreshing the machine snapshot; under the old per-snapshot
  // TTL the stale entry of another provider was re-persisted with every cycle
  // and lived forever.
  it("PLUG-411: vanished provider evicted by its own TTL while another provider keeps refreshing", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
    ];
    const inventory = {
      resources: [
        {
          id: "res-h1", label: "H1 Codex", providerId: "codex",
          scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
        },
        {
          id: "res-h1-claude", label: "H1 Claude", providerId: "claude-code",
          scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
        },
      ],
    };
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: { "source-native": inventory },
      measurements: {
        "source-native:res-h1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 15 }] },
        },
        "source-native:res-h1-claude": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    // Initial full load: both providers fresh, snapshot stamped
    const snap1 = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60_000,
    });
    const m1 = snap1.machines.find((m: any) => m.id === "host-1");
    expect(m1.providers.map((p: any) => p.providerId).sort()).toEqual(["claude-code", "codex"]);
    expect(m1.providers.every((p: any) => !p.warning)).toBe(true);

    // Claude resource vanishes from listResources; the codex tab keeps
    // refreshing every 120 s (popover interval), which re-saves the snapshot.
    inventory.resources = inventory.resources.filter((r: any) => r.providerId === "codex");

    currentTime += 120_000;
    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m2After = snap2.machines.find((m: any) => m.id === "host-1");
    // Within claude's own TTL (120 s < 300 s since its last fresh answer) the
    // entry is preserved, marked stale.
    const claude2 = m2After.providers.filter((p: any) => p.providerId === "claude-code");
    expect(claude2).toHaveLength(1);
    expect(claude2[0].warning).toBe("Данные устарели");
    expect(m2After.updatedAtMs).toBe(currentTime);

    // Three more codex refreshes (t0 + 480 s total): claude's own TTL has long
    // expired even though every cycle refreshed the machine snapshot.
    currentTime += 120_000;
    await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "codex", maxAgeMs: 0 });
    currentTime += 120_000;
    await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "codex", maxAgeMs: 0 });
    currentTime += 120_000;
    const snap5 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m1Expired = snap5.machines.find((m: any) => m.id === "host-1");
    expect(m1Expired.providers.filter((p: any) => p.providerId === "claude-code")).toHaveLength(0);
    // Codex itself stays fresh and unmarked across all cycles.
    const codex5 = m1Expired.providers.filter((p: any) => p.providerId === "codex");
    expect(codex5).toHaveLength(1);
    expect(codex5[0].warning).toBeNull();
    expect(m1Expired.updatedAtMs).toBe(currentTime);
  });

  // PLUG-417 (§4.1): vanished multi-account provider preserves ALL accounts in snapshot
  it("PLUG-417: vanished multi-account provider preserves ALL accounts in snapshot", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
    ];
    const inventory = {
      resources: [
        {
          id: "res-h1-codex-1", label: "H1 Codex 1", providerId: "codex",
          scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
        },
        {
          id: "res-h1-codex-2", label: "H1 Codex 2", providerId: "codex",
          scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
        },
        {
          id: "res-h1-claude", label: "H1 Claude", providerId: "claude-code",
          scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
        },
      ],
    };
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: { "source-native": inventory },
      measurements: {
        "source-native:res-h1-codex-1": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 15 }] },
        },
        "source-native:res-h1-codex-2": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 25 }] },
        },
        "source-native:res-h1-claude": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    // Initial load: 2 codex accounts and 1 claude account
    const snap1 = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: null, maxAgeMs: 60_000,
    });
    const m1 = snap1.machines.find((m: any) => m.id === "host-1");
    const codex1 = m1.providers.filter((p: any) => p.providerId === "codex");
    expect(codex1).toHaveLength(2);
    expect(codex1.every((p: any) => !p.warning)).toBe(true);

    // Both codex resources vanish from listResources; claude-code keeps refreshing
    inventory.resources = inventory.resources.filter((r: any) => r.providerId === "claude-code");

    currentTime += 120_000;
    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "claude-code", maxAgeMs: 0,
    });
    const m2 = snap2.machines.find((m: any) => m.id === "host-1");
    // Crucial check: BOTH codex accounts preserved from snapshot, marked with warning
    const codex2 = m2.providers.filter((p: any) => p.providerId === "codex");
    expect(codex2).toHaveLength(2);
    expect(codex2[0].warning).toBe("Данные устарели");
    expect(codex2[1].warning).toBe("Данные устарели");

    // After 300s TTL expires (t0 + 360s):
    currentTime += 240_000;
    const snap3 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "claude-code", maxAgeMs: 0,
    });
    const m3 = snap3.machines.find((m: any) => m.id === "host-1");
    expect(m3.providers.filter((p: any) => p.providerId === "codex")).toHaveLength(0);
    expect(m3.providers.filter((p: any) => p.providerId === "claude-code")).toHaveLength(1);
  });

  // PLUG-411: markDirty() (thread.idle / thread.failed) invalidates measurements
  // but preserves machineSnapshots for offline hosts.
  it("PLUG-411: markDirty does not evict machineSnapshots", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
      { id: "host-2", name: "Worker", status: "connected" },
    ];
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-h2", label: "H2 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-2", hostName: "Worker" },
            },
          ],
        },
      },
      measurements: {
        "source-native:res-h2": {
          usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 40 }] },
        },
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const first = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m2First = first.machines.find((m: any) => m.id === "host-2");
    expect(m2First.updatedAtMs).toBe(currentTime);
    expect(m2First.providers).toHaveLength(1);

    // Host 2 goes offline and thread.idle emits markDirty()
    hosts[1].status = "disconnected";
    await h.fakeHost.harness.behavior.emitThreadEvent("thread.idle", {} as any);
    currentTime += 120_000;

    const second = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m2Offline = second.machines.find((m: any) => m.id === "host-2");
    expect(m2Offline.status).toBe("disconnected");
    expect(m2Offline.updatedAtMs).toBe(m2First.updatedAtMs);
    expect(m2Offline.providers).toHaveLength(1);
  });

  // PLUG-411: collection error does not advance updatedAtMs
  it("PLUG-411: collection error does not advance updatedAtMs or overwrite valid snapshot", async () => {
    const hosts: Host[] = [
      { id: "host-1", name: "Primary", status: "connected" },
    ];
    let measurementVal: any = {
      usage: { status: "ok", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
    };
    const h = setupHarness({
      hosts,
      primaryHostId: "host-1",
      sources: [{ pluginId: "source-native", displayName: "Native" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-h1", label: "H1 Codex", providerId: "codex",
              scope: { kind: "host", hostId: "host-1", hostName: "Primary" },
            },
          ],
        },
      },
      measurements: {
        "source-native:res-h1": () => measurementVal,
      },
    });
    await providerUsagePlugin(h.bb, h.collectorOpts);

    const first = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
    });
    const m1First = first.machines.find((m: any) => m.id === "host-1");
    expect(m1First.updatedAtMs).toBe(currentTime);

    // Measurement starts failing
    measurementVal = { usage: { status: "error", message: "gateway timeout" } };
    currentTime += 80_000;

    const second = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "codex", maxAgeMs: 0,
    });
    const m1Second = second.machines.find((m: any) => m.id === "host-1");
    // Card shows error, but updatedAtMs does NOT advance to currentTime + 80_000
    expect(m1Second.providers[0].usage.status).toBe("error");
    expect(m1Second.updatedAtMs).toBe(m1First.updatedAtMs);
  });

  it("PLUG-437: canonical Claude accountKey and observedAt reach machines[].providers[]; whitespace keys normalize to null", async () => {
    const canonicalKey = "anthropic:account:00000000-0000-4000-8000-000000000001";
    const h = setupHarness({
      hosts: [
        { id: "host-primary", name: "Primary", status: "connected" },
        { id: "host-remote", name: "Remote", status: "connected" },
      ],
      primaryHostId: "host-primary",
      sources: [{ pluginId: "source-native", displayName: "Native Claude" }],
      inventories: {
        "source-native": {
          resources: [
            {
              id: "res-claude-primary",
              label: "claude-label-must-not-become-key",
              providerId: "claude-code",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: canonicalKey,
            },
            {
              id: "res-claude-remote",
              label: "remote-label",
              providerId: "claude-code",
              scope: { kind: "host", hostId: "host-remote", hostName: "Remote" },
              accountKey: "   ",
            },
          ],
        },
      },
      measurements: {
        "source-native:res-claude-primary": {
          accountKey: canonicalKey,
          observedAt: currentTime - 1234,
          usage: {
            status: "ok",
            accountEmail: "claude@example.com",
            planLabel: "Max",
            windows: [{ label: "Weekly limit", usedPercent: 22, resetsAt: null, cost: null }],
          },
        },
        "source-native:res-claude-remote": {
          accountKey: "   ",
          observedAt: currentTime - 5678,
          usage: {
            status: "ok",
            accountEmail: "remote@example.com",
            planLabel: "Pro",
            windows: [{ label: "Weekly limit", usedPercent: 33, resetsAt: null, cost: null }],
          },
        },
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snapshot = await h.registeredRpc.getUsage({
      force: true,
      machineIds: null,
      providerId: "claude-code",
      maxAgeMs: 0,
    });

    const primary = snapshot.machines.find((m: any) => m.id === "host-primary");
    const remote = snapshot.machines.find((m: any) => m.id === "host-remote");
    const primaryRow = primary.providers.find((row: any) => row.providerId === "claude-code");
    const remoteRow = remote.providers.find((row: any) => row.providerId === "claude-code");

    expect(primaryRow.accountKey).toBe(canonicalKey);
    expect(primaryRow.accountKey).not.toBe(primaryRow.accountLabel);
    expect(primaryRow.observedAt).toBe(currentTime - 1234);
    expect(remoteRow.accountKey).toBeNull();
    expect(remoteRow.observedAt).toBe(currentTime - 5678);
  });

  // Spec §6 п.2а: direct-mode Antigravity fallback when no pool accounts exist
  // (e.g. macOS Keychain installs with ~/.gemini/antigravity-cli and no
  // bridge-data/accounts directory).
  it("Spec 6.2a: direct-mode agy collects usage via native CLI on HOME without pool or oauth token file", async () => {
    const cliDir = path.join(tmpUserHome, ".gemini", "antigravity-cli");
    fs.mkdirSync(cliDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliDir, "cli.log"),
      "I1130 04:50:37.255603 1 server_oauth.go:226] OAuth: authenticated successfully as direct@example.com\n",
    );
    // Even if an oauth token file exists, ADR-0029 forbids reading it.
    const tokenPath = path.join(cliDir, "antigravity-oauth-token");
    fs.writeFileSync(tokenPath, '{"access_token":"secret-must-not-read"}', { mode: 0o000 });

    const agyUsagePayload = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.64, reset_time: "2026-12-05T18:06:37Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.96, reset_time: "2026-11-30T05:06:37Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.78, reset_time: "2026-12-05T20:11:50Z" },
                { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    };

    const prevSsh = process.env.SSH_CONNECTION;
    const prevForceFile = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    delete process.env.SSH_CONNECTION;
    delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    try {
      const h = setupHarness({
        hosts: [
          { id: "host-primary", name: "MacBook", status: "connected" },
          { id: "host-remote", name: "Remote", status: "connected" },
        ],
        primaryHostId: "host-primary",
        sources: [],
        inventories: {},
        providers: [{ id: "agy", displayName: "Antigravity (agy)", logoUrl: null }],
        spawnRunner: () => {
          const proc = new EventEmitter() as any;
          proc.stdout = new EventEmitter();
          proc.stderr = new EventEmitter();
          setTimeout(() => {
            proc.stdout.emit("data", Buffer.from(JSON.stringify(agyUsagePayload)));
            proc.emit("close", 0);
          }, 5);
          return proc;
        },
      });

      await providerUsagePlugin(h.bb, h.collectorOpts);
      const snap = await h.registeredRpc.getUsage({
        force: false, machineIds: null, providerId: null, maxAgeMs: 0,
      });

      expect(h.mockFetch).not.toHaveBeenCalled();
      expect(h.mockSpawn).toHaveBeenCalledTimes(1);
      expect(h.mockSpawn.mock.calls[0][1]).toEqual(["--output-format", "json", "-p", "/usage"]);
      expect(h.mockSpawn.mock.calls[0][2]?.env?.HOME).toBe(tmpUserHome);
      expect(h.mockSpawn.mock.calls[0][2]?.env?.SSH_CONNECTION).toBeUndefined();
      expect(h.mockSpawn.mock.calls[0][2]?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
      expect(h.mockSpawn.mock.calls[0][2]?.stdio).toEqual(["ignore", "pipe", "pipe"]);
      if (process.platform !== "win32") {
        expect(h.mockSpawn.mock.calls[0][2]?.detached).toBe(true);
      }

      const primary = snap.machines.find((m: any) => m.id === "host-primary");
      const remote = snap.machines.find((m: any) => m.id === "host-remote");
      const primaryAgy = primary.providers.filter((p: any) => p.providerId === "agy");
      const remoteAgy = remote.providers.filter((p: any) => p.providerId === "agy");

      expect(remoteAgy).toHaveLength(0);
      expect(primaryAgy).toHaveLength(1);
      expect(primaryAgy[0]).toMatchObject({
        id: "agy:direct",
        providerId: "agy",
        accountLabel: "direct@example.com",
        accountKey: null,
        observedAt: null,
        usage: {
          status: "ok",
          accountEmail: "direct@example.com",
          planLabel: "Direct",
          windows: [
            { label: "Gemini 5h", usedPercent: 4, resetsAt: "2026-11-30T05:06:37Z", cost: null },
            { label: "Claude 5h", usedPercent: 0, resetsAt: "1970-01-01T00:00:00Z", cost: null },
            { label: "Gemini Weekly", usedPercent: 36, resetsAt: "2026-12-05T18:06:37Z", cost: null },
            { label: "Claude Weekly", usedPercent: 22, resetsAt: "2026-12-05T20:11:50Z", cost: null },
          ],
        },
      });
      expect(primaryAgy[0].warning ?? null).toBeNull();

      // Within TTL: served from cache without respawning; scoped codex refresh preserves card.
      h.mockSpawn.mockClear();
      const snapCached = await h.registeredRpc.getUsage({
        force: false, machineIds: null, providerId: "codex", maxAgeMs: 60_000,
      });
      expect(h.mockSpawn).not.toHaveBeenCalled();
      expect(
        snapCached.machines.find((m: any) => m.id === "host-primary").providers
          .filter((p: any) => p.providerId === "agy"),
      ).toHaveLength(1);

      // Rapid thread.idle within 60 s min-spacing does not churn direct agy polls.
      await h.fakeHost.harness.behavior.emitThreadEvent("thread.idle", {} as any);
      await h.registeredRpc.getUsage({
        force: false, machineIds: null, providerId: "agy", maxAgeMs: 60_000,
      });
      expect(h.mockSpawn).not.toHaveBeenCalled();

      // Once 60 s have elapsed, the dirty direct cache respawns on next agy read.
      currentTime += 60_000;
      await h.registeredRpc.getUsage({
        force: false, machineIds: null, providerId: "agy", maxAgeMs: 60_000,
      });
      expect(h.mockSpawn).toHaveBeenCalledTimes(1);

      // Explicit force refresh bypasses the 60 s minimum spacing immediately.
      await h.registeredRpc.getUsage({
        force: true, machineIds: null, providerId: "agy", maxAgeMs: 60_000,
      });
      expect(h.mockSpawn).toHaveBeenCalledTimes(2);
    } finally {
      try { fs.chmodSync(tokenPath, 0o600); } catch {}
      if (prevSsh !== undefined) process.env.SSH_CONNECTION = prevSsh;
      if (prevForceFile !== undefined) process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = prevForceFile;
    }
  });

  it("Spec 6.2a: direct-mode agy without cli.log emits null accountLabel/accountEmail and preserves stale warning on transient failure", async () => {
    fs.mkdirSync(path.join(tmpUserHome, ".gemini", "antigravity-cli"), { recursive: true });
    let failNext = false;
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "MacBook", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity (agy)", logoUrl: null }],
      spawnRunner: () => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => {
          if (failNext) {
            proc.stderr.emit("data", Buffer.from("temporary network timeout"));
            proc.emit("close", 1);
          } else {
            proc.stdout.emit("data", Buffer.from(JSON.stringify({
              status: "SUCCESS",
              command: {
                name: "usage",
                data: {
                  groups: [{
                    name: "Gemini Models",
                    buckets: [{ id: "gemini-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.8, reset_time: null }],
                  }],
                },
              },
            })));
            proc.emit("close", 0);
          }
        }, 5);
        return proc;
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap1 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    const card1 = snap1.machines[0].providers.find((p: any) => p.providerId === "agy");
    expect(card1.id).toBe("agy:direct");
    expect(card1.accountLabel).toBeNull();
    expect(card1.usage).toEqual({
      status: "ok",
      accountEmail: null,
      planLabel: "Direct",
      windows: [{ label: "Gemini 5h", usedPercent: 20, resetsAt: null, cost: null }],
    });

    // Transient failure preserves last-known ok windows with honest stale warning.
    failNext = true;
    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    const card2 = snap2.machines[0].providers.find((p: any) => p.providerId === "agy");
    expect(card2.usage.status).toBe("ok");
    expect(card2.usage.windows).toEqual([{ label: "Gemini 5h", usedPercent: 20, resetsAt: null, cost: null }]);
    expect(card2.warning).toBe("Usage could not be refreshed. Showing last known data.");

    // Recovery clears the warning.
    failNext = false;
    const snap3 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    const card3 = snap3.machines[0].providers.find((p: any) => p.providerId === "agy");
    expect(card3.usage.status).toBe("ok");
    expect(card3.warning ?? null).toBeNull();
  });

  it("Spec 6.2a: direct-mode agy classifies cold-start and post-ok ENOENT, real agy unauthenticated, expired, and generic errors locally", async () => {
    fs.mkdirSync(path.join(tmpUserHome, ".gemini", "antigravity-cli"), { recursive: true });
    let mode: "enoent" | "unauth" | "unauth-stdout" | "ok" | "expired" | "error" = "enoent";
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "MacBook", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity (agy)", logoUrl: null }],
      spawnRunner: () => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => {
          if (mode === "enoent") {
            const err: any = new Error("spawn agy ENOENT");
            err.code = "ENOENT";
            proc.emit("error", err);
          } else if (mode === "unauth") {
            proc.stderr.emit("data", Buffer.from("Print mode: not logged in and no controlling terminal; cannot complete interactive login"));
            proc.emit("close", 1);
          } else if (mode === "unauth-stdout") {
            // Both stderr and stdout must be inspected when stderr carries only a warning.
            proc.stderr.emit("data", Buffer.from("warning: silent auth skipped"));
            proc.stdout.emit("data", Buffer.from("You are not logged into Antigravity."));
            proc.emit("close", 1);
          } else if (mode === "ok") {
            proc.stdout.emit("data", Buffer.from(JSON.stringify({
              status: "SUCCESS",
              command: {
                name: "usage",
                data: {
                  groups: [{
                    name: "Gemini Models",
                    buckets: [{ id: "gemini-5h", name: "Five Hour", window: "5h", remaining_fraction: 0.9, reset_time: null }],
                  }],
                },
              },
            })));
            proc.emit("close", 0);
          } else if (mode === "expired") {
            proc.stderr.emit("data", Buffer.from("OAuth token expired (invalid_grant)"));
            proc.emit("close", 1);
          } else {
            proc.stderr.emit("data", Buffer.from("HTTP 503 backend unavailable"));
            proc.emit("close", 1);
          }
        }, 5);
        return proc;
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    const s1 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "agy", maxAgeMs: 0 });
    expect(s1.machines[0].error).toBeNull();
    expect(s1.machines[0].providers[0].usage).toEqual({ status: "not_installed" });

    mode = "unauth";
    const s2 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "agy", maxAgeMs: 0 });
    expect(s2.machines[0].providers[0].usage).toEqual({ status: "unauthenticated" });

    // Logout after a prior ok must surface unauthenticated (not hide behind stale ok windows).
    mode = "ok";
    const sOk = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "agy", maxAgeMs: 0 });
    expect(sOk.machines[0].providers[0].usage.status).toBe("ok");

    mode = "unauth-stdout";
    const sLogout = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "agy", maxAgeMs: 0 });
    expect(sLogout.machines[0].providers[0].usage).toEqual({ status: "unauthenticated" });

    mode = "expired";
    const s3 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "agy", maxAgeMs: 0 });
    expect(s3.machines[0].providers[0].usage).toEqual({ status: "expired" });

    mode = "error";
    const s4 = await h.registeredRpc.getUsage({ force: true, machineIds: null, providerId: "agy", maxAgeMs: 0 });
    expect(s4.machines[0].providers[0].usage).toEqual({
      status: "error",
      message: "HTTP 503 backend unavailable",
    });
  });

  it("Spec 6.2a: pool mode takes precedence over direct ~/.gemini/antigravity-cli and sets SSH_CONNECTION for file-token isolation", async () => {
    // Both direct ~/.gemini/antigravity-cli AND a pool account exist.
    fs.mkdirSync(path.join(tmpUserHome, ".gemini", "antigravity-cli"), { recursive: true });
    const poolDir = path.join(
      tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts",
      "pool@example.com", ".gemini", "antigravity-cli",
    );
    fs.mkdirSync(poolDir, { recursive: true });
    fs.writeFileSync(path.join(poolDir, "antigravity-oauth-token"), "mock-token");

    const prevSsh = process.env.SSH_CONNECTION;
    const prevForceFile = process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    delete process.env.SSH_CONNECTION;
    delete process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
    try {
      const h = setupHarness({
        hosts: [{ id: "host-primary", name: "Server", status: "connected" }],
        primaryHostId: "host-primary",
        sources: [],
        inventories: {},
        providers: [{ id: "agy", displayName: "Antigravity (agy)", logoUrl: null }],
      });

      await providerUsagePlugin(h.bb, h.collectorOpts);
      const snap = await h.registeredRpc.getUsage({
        force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
      });

      const agyCards = snap.machines[0].providers.filter((p: any) => p.providerId === "agy");
      expect(agyCards.map((p: any) => p.id)).toEqual(["agy:pool@example.com"]);
      expect(h.mockSpawn).toHaveBeenCalledTimes(1);
      expect(h.mockSpawn.mock.calls[0][2]?.env?.HOME).toBe(
        path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts", "pool@example.com"),
      );
      expect(h.mockSpawn.mock.calls[0][2]?.env?.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
      expect(h.mockSpawn.mock.calls[0][2]?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("1");
    } finally {
      if (prevSsh !== undefined) process.env.SSH_CONNECTION = prevSsh;
      if (prevForceFile !== undefined) process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = prevForceFile;
    }
  });

  // D9: usage-pro allows acp-devin from provider-devin while blocking acp-antigravity, acp-opencode, acp-cursor
  it("PLUG-496: usage-pro fetches and renders acp-devin while blocking acp-antigravity, acp-opencode and acp-cursor", async () => {
    const devinKey = "cognition:devin:org-devin-1:usr-devin-1";
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [
        { pluginId: "provider-devin", displayName: "Devin provider" },
        { pluginId: "source-acp", displayName: "Other ACP Sources" },
      ],
      inventories: {
        "provider-devin": {
          resources: [
            {
              id: "host-primary:acp-devin",
              label: "Devin",
              providerId: "acp-devin",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: devinKey,
            },
          ],
        },
        "source-acp": {
          resources: [
            {
              id: "res-acp-ag",
              label: "ACP Antigravity",
              providerId: "acp-antigravity",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: null,
            },
            {
              id: "res-acp-oc",
              label: "ACP OpenCode",
              providerId: "acp-opencode",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: null,
            },
            {
              id: "res-acp-cur",
              label: "ACP Cursor",
              providerId: "acp-cursor",
              scope: { kind: "host", hostId: "host-primary", hostName: "Primary" },
              accountKey: null,
            },
          ],
        },
      },
      measurements: {
        "provider-devin:host-primary:acp-devin": {
          accountKey: devinKey,
          observedAt: 1_700_000_005_000,
          usage: {
            status: "ok",
            plan: { id: "max", multiplier: null },
            accountEmail: "dev@example.test",
            planLabel: "Max",
            windows: [
              {
                id: "weekly",
                kind: "weekly",
                label: "Weekly limit",
                usedPercent: 15,
                resetsAt: "2026-12-10T00:00:00.000Z",
                model: null,
                cost: null,
              },
            ],
          },
        },
      },
      providers: [
        { id: "acp-devin", displayName: "Devin", logoUrl: null },
        { id: "acp-antigravity", displayName: "Google Antigravity", logoUrl: null },
        { id: "acp-opencode", displayName: "OpenCode", logoUrl: null },
        { id: "acp-cursor", displayName: "Cursor", logoUrl: null },
      ],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap = await h.registeredRpc.getUsage({
      force: true,
      machineIds: null,
      providerId: null,
      maxAgeMs: 0,
    });

    const fetchCalls = h.rpcCalls.filter((c) => c.method === usageFetchMethod);
    expect(fetchCalls).toEqual([
      { pluginId: "provider-devin", method: usageFetchMethod, resourceId: "host-primary:acp-devin" },
    ]);

    const primary = snap.machines.find((m: any) => m.id === "host-primary");
    expect(primary.providers.map((p: any) => p.providerId)).toEqual(["acp-devin"]);
    expect(primary.providers[0].accountKey).toBe(devinKey);
    expect(primary.providers[0].observedAt).toBe(1_700_000_005_000);
    expect(primary.providers[0].usage.status).toBe("ok");
    expect(primary.providers[0].usage.planLabel).toBe("Max");
    expect(primary.providers[0].usage.windows[0].usedPercent).toBe(15);
  });

  // D10: shared accountKey deduplicates across machines with freshest observedAt; distinct key stays separate; not_installed hidden
  it("PLUG-496: acp-devin deduplicates shared accountKey across machines, isolates distinct key and hides not_installed", async () => {
    const sharedKey = "cognition:devin:org-shared:usr-shared";
    const distinctKey = "cognition:devin:personal:usr-other";

    const h = setupHarness({
      hosts: [
        { id: "host-a", name: "Main", status: "connected" },
        { id: "host-b", name: "Worker B", status: "connected" },
        { id: "host-c", name: "Worker C", status: "connected" },
        { id: "host-d", name: "Worker D", status: "connected" },
      ],
      primaryHostId: "host-a",
      sources: [{ pluginId: "provider-devin", displayName: "Devin provider" }],
      inventories: {
        "provider-devin": {
          resources: [
            {
              id: "host-a:acp-devin",
              label: "Devin",
              providerId: "acp-devin",
              scope: { kind: "host", hostId: "host-a", hostName: "Main" },
              accountKey: sharedKey,
            },
            {
              id: "host-b:acp-devin",
              label: "Devin",
              providerId: "acp-devin",
              scope: { kind: "host", hostId: "host-b", hostName: "Worker B" },
              accountKey: sharedKey,
            },
            {
              id: "host-c:acp-devin",
              label: "Devin",
              providerId: "acp-devin",
              scope: { kind: "host", hostId: "host-c", hostName: "Worker C" },
              accountKey: distinctKey,
            },
            {
              id: "host-d:acp-devin",
              label: "Devin",
              providerId: "acp-devin",
              scope: { kind: "host", hostId: "host-d", hostName: "Worker D" },
              accountKey: null,
            },
          ],
        },
      },
      measurements: {
        "provider-devin:host-a:acp-devin": {
          accountKey: sharedKey,
          observedAt: 1_700_000_001_000,
          usage: {
            status: "ok",
            plan: { id: "max", multiplier: null },
            accountEmail: "shared@example.test",
            planLabel: "Max",
            windows: [
              { id: "weekly", kind: "weekly", label: "Weekly limit", usedPercent: 40, resetsAt: "2026-12-10T00:00:00.000Z", model: null, cost: null },
            ],
          },
        },
        "provider-devin:host-b:acp-devin": {
          accountKey: sharedKey,
          observedAt: 1_700_000_009_000,
          usage: {
            status: "ok",
            plan: { id: "max", multiplier: null },
            accountEmail: "shared@example.test",
            planLabel: "Max",
            windows: [
              { id: "weekly", kind: "weekly", label: "Weekly limit", usedPercent: 25, resetsAt: "2026-12-10T00:00:00.000Z", model: null, cost: null },
            ],
          },
        },
        "provider-devin:host-c:acp-devin": {
          accountKey: distinctKey,
          observedAt: 1_700_000_005_000,
          usage: {
            status: "ok",
            plan: { id: "pro", multiplier: null },
            accountEmail: "other@example.test",
            planLabel: "Pro",
            windows: [
              { id: "weekly", kind: "weekly", label: "Weekly limit", usedPercent: 70, resetsAt: "2026-12-10T00:00:00.000Z", model: null, cost: null },
            ],
          },
        },
        "provider-devin:host-d:acp-devin": {
          accountKey: null,
          observedAt: null,
          usage: {
            status: "not_installed",
            plan: null,
            accountEmail: null,
            planLabel: null,
          },
        },
      },
      providers: [{ id: "acp-devin", displayName: "Devin", logoUrl: null }],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap = await h.registeredRpc.getUsage({
      force: true,
      machineIds: null,
      providerId: null,
      maxAgeMs: 0,
    });

    // Feed real getUsage output into the bundle's buildLogicalQuotas
    const bundle = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "app.bundle.js"), "utf8");
    const extractFn = (name: string) => {
      const marker = `function ${name}(`;
      const start = bundle.indexOf(marker);
      let paren = 0;
      let argsEnd = -1;
      for (let i = start + marker.length - 1; i < bundle.length; i += 1) {
        if (bundle[i] === "(") paren += 1;
        else if (bundle[i] === ")") { paren -= 1; if (paren === 0) { argsEnd = i; break; } }
      }
      const braceStart = bundle.indexOf("{", argsEnd);
      let depth = 0;
      let quote = "";
      let escaped = false;
      for (let i = braceStart; i < bundle.length; i += 1) {
        const c = bundle[i];
        if (quote) {
          if (escaped) escaped = false;
          else if (c === "\\") escaped = true;
          else if (c === quote) quote = "";
          continue;
        }
        if (c === '"' || c === "'" || c === "`") quote = c;
        else if (c === "{") depth += 1;
        else if (c === "}") { depth -= 1; if (depth === 0) return bundle.slice(start, i + 1); }
      }
      throw new Error(`unterminated ${name}`);
    };
    const fnNames = [
      "configuredMachines",
      "logicalMachines",
      "machineProviderAccounts",
      "normalizeLogicalAccountKey",
      "machineSpecificPlanLabel",
      "nonMachinePlanLabel",
      "logicalWindowsForRow",
      "logicalEntryUsable",
      "compareLogicalObservations",
      "logicalQuotaPlanLabel",
      "completeLogicalQuota",
      "buildLogicalQuotas",
    ];
    const helpers = new Function(`${fnNames.map(extractFn).join("\n")}; return { buildLogicalQuotas };`)();
    const quotas = helpers.buildLogicalQuotas(snap.machines, "acp-devin", false);

    expect(quotas).toHaveLength(2);
    expect(quotas[0].key).toBe(`known:${JSON.stringify(["acp-devin", sharedKey])}`);
    expect(quotas[0].entries.map((e: any) => e.machine.id)).toEqual(["host-a", "host-b"]);
    expect(quotas[0].windows[0].usedPercent).toBe(25); // freshest observedAt (host-b)

    expect(quotas[1].key).toBe(`known:${JSON.stringify(["acp-devin", distinctKey])}`);
    expect(quotas[1].entries.map((e: any) => e.machine.id)).toEqual(["host-c"]);
    expect(quotas[1].windows[0].usedPercent).toBe(70);

    // host-d with not_installed is hidden
    const allEntryMachineIds = quotas.flatMap((q: any) => q.entries.map((e: any) => e.machine.id));
    expect(allEntryMachineIds).not.toContain("host-d");
  });

  // D11: providerOrder places acp-devin before acp-argon and normalizes Devin model window labels for formatWindowLabel
  it("PLUG-496: providerOrder places acp-devin before acp-argon and normalizes Devin model window labels for formatWindowLabel", async () => {
    const argonDir = path.join(tmpUserHome, ".bb", "plugins", "provider-argon");
    fs.mkdirSync(argonDir, { recursive: true });
    fs.writeFileSync(
      path.join(argonDir, "accounts-usage.json"),
      JSON.stringify({
        accounts: {
          "argon-acc": {
            daily: { percent: 10, resetEpochSec: 1_800_000_000 },
            weekly: { percent: 20, resetEpochSec: 1_800_100_000 },
            tier: "pro",
            updatedAt: currentTime,
            stale: false,
          },
        },
      }),
    );

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [
        { pluginId: "source-codex", displayName: "Codex" },
        { pluginId: "source-claude", displayName: "Claude" },
        { pluginId: "provider-devin", displayName: "Devin" },
      ],
      inventories: {
        "source-codex": {
          resources: [
            { id: "res-codex", label: "Codex", providerId: "codex", scope: { kind: "host", hostId: "host-primary", hostName: "Primary" }, accountKey: "openai:chatgpt:acc-1" },
          ],
        },
        "source-claude": {
          resources: [
            { id: "res-claude", label: "Claude", providerId: "claude-code", scope: { kind: "host", hostId: "host-primary", hostName: "Primary" }, accountKey: "anthropic:account:acc-1" },
          ],
        },
        "provider-devin": {
          resources: [
            { id: "host-primary:acp-devin", label: "Devin", providerId: "acp-devin", scope: { kind: "host", hostId: "host-primary", hostName: "Primary" }, accountKey: "cognition:devin:org-1:usr-1" },
          ],
        },
      },
      measurements: {
        "source-codex:res-codex": {
          accountKey: "openai:chatgpt:acc-1",
          observedAt: currentTime,
          usage: { status: "ok", plan: { id: "plus", multiplier: null }, accountEmail: "c@example.test", planLabel: "Plus", windows: [{ id: "w1", kind: "weekly", label: "Weekly limit", usedPercent: 10, resetsAt: null, model: null, cost: null }] },
        },
        "source-claude:res-claude": {
          accountKey: "anthropic:account:acc-1",
          observedAt: currentTime,
          usage: { status: "ok", plan: { id: "max", multiplier: null }, accountEmail: "cl@example.test", planLabel: "Max", windows: [{ id: "w1", kind: "weekly", label: "Weekly limit", usedPercent: 15, resetsAt: null, model: null, cost: null }] },
        },
        "provider-devin:host-primary:acp-devin": {
          accountKey: "cognition:devin:org-1:usr-1",
          observedAt: currentTime,
          usage: {
            status: "ok",
            plan: { id: "max", multiplier: null },
            accountEmail: "dev@example.test",
            planLabel: "Max",
            windows: [
              { id: "daily", kind: "daily", label: "Daily limit", usedPercent: 10, resetsAt: null, model: null, cost: null },
              { id: "weekly", kind: "weekly", label: "Weekly limit", usedPercent: 20, resetsAt: null, model: null, cost: null },
              { id: "model:daily:swe-2-1", kind: "daily", label: "Daily · SWE-2.1", usedPercent: 30, resetsAt: null, model: "SWE-2.1", cost: null },
              { id: "model:weekly:swe-2-1", kind: "weekly", label: "Weekly · SWE-2.1", usedPercent: 40, resetsAt: null, model: "SWE-2.1", cost: null },
              { id: "billing-cycle", kind: "custom", label: "Billing cycle", usedPercent: 50, resetsAt: null, model: null, cost: { usedUsdCents: 500, limitUsdCents: 1000 } },
              { id: "acu-limit", kind: "custom", label: "ACU limit", usedPercent: 60, resetsAt: null, model: null, cost: null },
              { id: "extra-usage", kind: "custom", label: "Extra usage", usedPercent: 70, resetsAt: null, model: null, cost: null },
              { id: "prompt-credits", kind: "custom", label: "Prompt credits", usedPercent: 80, resetsAt: null, model: null, cost: null },
              { id: "flow-credits", kind: "custom", label: "Flow credits", usedPercent: 90, resetsAt: null, model: null, cost: null },
            ],
          },
        },
      },
      providers: [
        { id: "acp-argon", displayName: "Gemini Web", logoUrl: null },
        { id: "acp-devin", displayName: "Devin", logoUrl: null },
        { id: "claude-code", displayName: "Claude", logoUrl: null },
        { id: "codex", displayName: "Codex", logoUrl: null },
      ],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    const snap = await h.registeredRpc.getUsage({
      force: true,
      machineIds: null,
      providerId: null,
      maxAgeMs: 0,
    });

    const primary = snap.machines.find((m: any) => m.id === "host-primary");
    expect(primary.providers.map((p: any) => p.providerId)).toEqual([
      "codex",
      "claude-code",
      "acp-devin",
      "acp-argon",
    ]);

    const devinCard = primary.providers.find((p: any) => p.providerId === "acp-devin");
    const normalizedLabels = devinCard.usage.windows.map((w: any) => w.label);
    // Verify normalizeUsageMeasurement rewrote daily/weekly model labels as documented
    expect(normalizedLabels).toEqual([
      "Daily limit",
      "Weekly limit",
      "Daily limit · SWE-2.1",
      "Weekly · SWE-2.1",
      "Billing cycle",
      "ACU limit",
      "Extra usage",
      "Prompt credits",
      "Flow credits",
    ]);

    // Verify real chain: normalizeUsageMeasurement -> formatWindowLabel (from app.bundle.js)
    const bundle = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "app.bundle.js"), "utf8");
    const start = bundle.indexOf("function formatWindowLabel(");
    const end = bundle.indexOf("function sortUsageWindows(", start);
    const { formatWindowLabel } = new Function(`${bundle.slice(start, end)}; return { formatWindowLabel };`)();
    expect(normalizedLabels.map(formatWindowLabel)).toEqual([
      "Дневной лимит",
      "Недельный лимит",
      "День (SWE-2.1)",
      "Неделя (SWE-2.1)",
      "Лимит цикла",
      "Лимит ACU",
      "Доп. баланс (Extra usage)",
      "Кредиты запросов",
      "Кредиты действий",
    ]);
  });

  it("PLUG-669: pool agy failure keeps cached ok windows with warning without advancing updatedAtMs and clears on recovery", async () => {
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    const label = "pool-warn@example.com";
    const dir = path.join(baseDir, label, ".gemini", "antigravity-cli");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");

    let failMode = false;
    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
      spawnRunner: () => {
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => {
          if (failMode) {
            proc.stderr.emit("data", Buffer.from("upstream 503"));
            proc.emit("close", 1);
          } else {
            proc.stdout.emit(
              "data",
              Buffer.from(
                JSON.stringify({
                  command: {
                    data: {
                      groups: [
                        {
                          name: "Gemini",
                          buckets: [
                            { name: "Gemini 5h", window: "5h", remaining_fraction: 0.7, reset_time: "2027-01-03T00:00:00Z" },
                          ],
                        },
                      ],
                    },
                  },
                }),
              ),
            );
            proc.emit("close", 0);
          }
        }, 5);
        return proc;
      },
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);

    // Initial ok poll sets updatedAtMs
    const snap1 = await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    const m1 = snap1.machines.find((m: any) => m.id === "host-primary");
    const c1 = m1.providers.find((p: any) => p.accountLabel === label);
    expect(c1.usage.status).toBe("ok");
    expect(c1.usage.windows[0].usedPercent).toBe(30);
    expect(c1.warning).toBeUndefined();
    expect(m1.updatedAtMs).toBe(currentTime);
    const initialUpdatedAt = m1.updatedAtMs;

    // Subsequent failure on force keeps ok windows + warning and does NOT advance updatedAtMs
    failMode = true;
    currentTime += 60_000;
    const snap2 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    const m2 = snap2.machines.find((m: any) => m.id === "host-primary");
    const c2 = m2.providers.find((p: any) => p.accountLabel === label);
    expect(m2.error).toBeNull();
    expect(c2.usage.status).toBe("ok");
    expect(c2.usage.windows[0].usedPercent).toBe(30);
    expect(c2.warning).toBe("Usage could not be refreshed. Showing last known data.");
    expect(m2.updatedAtMs).toBe(initialUpdatedAt);

    // Recovery clears warning and advances updatedAtMs
    failMode = false;
    currentTime += 60_000;
    const snap3 = await h.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    const m3 = snap3.machines.find((m: any) => m.id === "host-primary");
    const c3 = m3.providers.find((p: any) => p.accountLabel === label);
    expect(c3.warning).toBeUndefined();
    expect(m3.updatedAtMs).toBe(currentTime);
  });

  it("PLUG-669: thread.idle and thread.failed from codex/claude-code do not invalidate agy pool cache", async () => {
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    const label = "isolated@example.com";
    const dir = path.join(baseDir, label, ".gemini", "antigravity-cli");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");

    const h = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
    });

    await providerUsagePlugin(h.bb, h.collectorOpts);
    await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    expect(h.mockSpawn).toHaveBeenCalledTimes(1);

    currentTime += 5 * 60_000;
    h.mockSpawn.mockClear();
    await h.fakeHost.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: "thr-codex-1", providerId: "codex" },
    } as any);
    await h.fakeHost.harness.behavior.emitThreadEvent("thread.failed", {
      thread: { id: "thr-claude-1", providerId: "claude-code" },
    } as any);

    await h.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    expect(h.mockSpawn).not.toHaveBeenCalled();
  });

  it("PLUG-669: multi-account pool polls serially (maxConcurrency=1) and persists disk cache across plugin instances", async () => {
    const baseDir = path.join(tmpUserHome, ".bb", "plugins", "provider-agy", "bridge-data", "accounts");
    for (const label of ["alpha@example.com", "beta@example.com", "gamma@example.com"]) {
      const dir = path.join(baseDir, label, ".gemini", "antigravity-cli");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), "mock-token");
    }

    let active = 0;
    let maxActive = 0;
    const h1 = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
      spawnRunner: () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        const proc = new EventEmitter() as any;
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        setTimeout(() => {
          proc.stdout.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                command: {
                  data: {
                    groups: [
                      {
                        name: "Gemini",
                        buckets: [
                          { name: "Gemini 5h", window: "5h", remaining_fraction: 0.6, reset_time: "2027-01-03T00:00:00Z" },
                        ],
                      },
                    ],
                  },
                },
              }),
            ),
          );
          active -= 1;
          proc.emit("close", 0);
        }, 5);
        return proc;
      },
    });

    await providerUsagePlugin(h1.bb, h1.collectorOpts);

    // First getUsage polls strictly 1 account (alpha) — no burst across all 3
    const snap1 = await h1.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    expect(maxActive).toBe(1);
    expect(h1.mockSpawn).toHaveBeenCalledTimes(1);
    expect(h1.mockSpawn.mock.calls[0][2]?.env?.HOME).toBe(path.join(baseDir, "alpha@example.com"));
    const alpha1 = snap1.machines[0].providers.find((p: any) => p.accountLabel === "alpha@example.com");
    expect(alpha1.usage.windows[0].usedPercent).toBe(40);

    // Poll beta and gamma serially via force with >= 15s spacing
    currentTime += 20_000;
    await h1.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    currentTime += 20_000;
    await h1.registeredRpc.getUsage({
      force: true, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    expect(maxActive).toBe(1);
    expect(h1.mockSpawn).toHaveBeenCalledTimes(3);

    // Second plugin instance hydrates disk cache and does 0 agy spawns on force=false
    currentTime += 5 * 60_000;
    const h2 = setupHarness({
      hosts: [{ id: "host-primary", name: "Primary", status: "connected" }],
      primaryHostId: "host-primary",
      sources: [],
      inventories: {},
      providers: [{ id: "agy", displayName: "Antigravity", logoUrl: null }],
    });
    await providerUsagePlugin(h2.bb, h2.collectorOpts);
    const snap2 = await h2.registeredRpc.getUsage({
      force: false, machineIds: null, providerId: "agy", maxAgeMs: 0,
    });
    expect(h2.mockSpawn).not.toHaveBeenCalled();
    const cards2 = snap2.machines[0].providers.filter((p: any) => p.providerId === "agy");
    expect(cards2).toHaveLength(3);
    expect(cards2.every((c: any) => c.usage?.status === "ok" && c.usage.windows[0]?.usedPercent === 40)).toBe(true);
  });

});
