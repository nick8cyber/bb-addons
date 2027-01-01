import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const pluginDir = path.dirname(new URL(import.meta.url).pathname);

// The panel logic lives inside the checked-in app.bundle.js, which is not
// importable (it throws without globalThis.__bbPluginRuntime). Like
// usage-app-schema.test.ts we evaluate the extracted `function` declarations
// directly — they are pure helpers with no runtime imports.
function extractFunctionSource(bundle: string, name: string): string {
  const marker = `function ${name}(`;
  const start = bundle.indexOf(marker);
  if (start < 0) throw new Error(`cannot locate ${marker} in app.bundle.js`);
  let parenDepth = 0;
  let argsEnd = -1;
  for (let i = start + marker.length - 1; i < bundle.length; i += 1) {
    if (bundle[i] === "(") parenDepth++;
    else if (bundle[i] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        argsEnd = i;
        break;
      }
    }
  }
  const braceStart = bundle.indexOf("{", argsEnd);
  let depth = 0;
  let end = -1;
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
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) throw new Error(`function ${name} body is not terminated in app.bundle.js`);
  return bundle.slice(start, end);
}

const FN_NAMES = [
  "configuredMachines",
  "allMachinesSelected",
  "shouldShowFooterStrip",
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
  "logicalProviderTabTone",
  "machinesNeedingStatusRows",
  "logicalEntryState",
  "logicalEntryMarks",
  "accountRotationWindows",
  "freestMachine",
  "machineWorstPct",
  "sortUsageWindows",
  "formatWindowLabel",
  "offlineMachineText",
] as const;

function loadBundleHelpers() {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
  const body = FN_NAMES.map((n) => extractFunctionSource(bundle, n)).join("\n");
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const build = new Function(`const ALL_MACHINES_ID="all";\n${body}; return { ${FN_NAMES.join(", ")} };`);
  return build() as Record<(typeof FN_NAMES)[number], (...args: any[]) => any>;
}

const H = loadBundleHelpers();

type Window_ = { label: string; usedPercent: number };
const win = (label: string, usedPercent: number): Window_ => ({ label, usedPercent });

const okAccount = (
  providerId: string,
  windows: Window_[],
  planLabel: string | null = "Team",
  id = `${providerId}:${Math.random().toString(36).slice(2, 8)}`,
  extra: Record<string, unknown> = {},
) => ({
  id,
  providerId,
  usage: { status: "ok", accountEmail: null, planLabel, windows },
  ...extra,
});

const machine = (
  id: string,
  providers: any[],
  status: "connected" | "disconnected" = "connected",
  extra: Record<string, unknown> = {},
) => ({
  id,
  displayName: id,
  status,
  providers,
  error: null,
  server: false,
  updatedAtMs: null,
  ...extra,
});

describe("PLUG-411 configuredMachines / allMachinesSelected", () => {
  it("counts only non-source machines, including offline ones with empty providers", () => {
    const machines = [
      machine("main", []),
      machine("worker", [], "disconnected"),
      machine("source:account-pool", [], "connected"),
    ];
    expect(H.configuredMachines(machines)).toHaveLength(2);
  });

  it("hides the all-machines item below two configured machines", () => {
    expect(H.allMachinesSelected([machine("main", [])], null)).toBe(false);
    expect(
      H.allMachinesSelected(
        [machine("main", []), machine("source:account-pool", [])],
        null,
      ),
    ).toBe(false);
  });

  it("is selected by default and by explicit choice at two configured machines", () => {
    const machines = [machine("main", []), machine("worker", [], "disconnected")];
    expect(H.allMachinesSelected(machines, null)).toBe(true);
    expect(H.allMachinesSelected(machines, "all")).toBe(true);
    expect(H.allMachinesSelected(machines, "main")).toBe(false);
  });
});

describe("PLUG-411 freestMachine («Свободнее всего»)", () => {
  const provider = "claude-code";

  it("picks the machine with the smallest worst window and labels it via formatWindowLabel", () => {
    const machines = [
      machine("main", [
        okAccount(provider, [win("Five-hour limit", 62), win("Weekly limit", 87)]),
        okAccount(provider, [win("Five-hour limit", 20)], "Team", "claude-code:other"),
      ]),
      machine("worker", [okAccount(provider, [win("Five-hour limit", 18), win("Weekly limit", 31)])]),
    ];
    const best = H.freestMachine(machines, provider, false);
    expect(best.machine.id).toBe("worker");
    expect(best.freePct).toBe(69);
    expect(best.windowLabel).toBe("Недельный лимит");
  });

  it("a machine with one full and one empty account counts as busy", () => {
    const machines = [
      machine("main", [
        okAccount(provider, [win("Weekly limit", 95)]),
        okAccount(provider, [win("Weekly limit", 5)], "Team", "claude-code:empty"),
      ]),
      machine("worker", [okAccount(provider, [win("Weekly limit", 90)])]),
    ];
    expect(H.freestMachine(machines, provider, false).machine.id).toBe("worker");
  });

  it("first machine wins a tie", () => {
    const machines = [
      machine("main", [okAccount(provider, [win("Weekly limit", 50)])], "connected", { server: true }),
      machine("worker", [okAccount(provider, [win("Weekly limit", 50)])]),
    ];
    expect(H.freestMachine(machines, provider, false).machine.id).toBe("main");
  });

  it("clamps freePct at zero when the best window is over 100%", () => {
    const machines = [
      machine("main", [okAccount(provider, [win("Weekly limit", 150)])]),
      machine("worker", [okAccount(provider, [win("Weekly limit", 120)])]),
    ];
    expect(H.freestMachine(machines, provider, false).freePct).toBe(0);
  });

  it("excludes parked / out-of-rotation / install-unavailable accounts by planLabel", () => {
    for (const planLabel of ["Out of rotation", "Parked: tos-disabled", "Install unavailable: agn-1"]) {
      const machines = [
        machine("main", [okAccount(provider, [win("Weekly limit", 10)], planLabel)]),
        machine("worker", [okAccount(provider, [win("Weekly limit", 30)])]),
      ];
      // Only one participant remains — no hint line at all.
      expect(H.freestMachine(machines, provider, false), planLabel).toBeNull();
    }
  });

  it("excludes accounts with a warning (stale data) from freest calculation", () => {
    const staleAcct = {
      ...okAccount(provider, [win("Weekly limit", 10)]),
      warning: "Данные устарели",
    };
    const machines = [
      machine("main", [staleAcct]),
      machine("worker", [okAccount(provider, [win("Weekly limit", 30)])]),
    ];
    // Main is excluded due to warning, only 1 participant remains -> null
    expect(H.freestMachine(machines, provider, false)).toBeNull();
  });

  it("skips disconnected machines and needs at least two participants", () => {
    const machines = [
      machine("main", [okAccount(provider, [win("Weekly limit", 10)])]),
      machine("worker", [okAccount(provider, [win("Weekly limit", 20)])], "disconnected"),
    ];
    expect(H.freestMachine(machines, provider, false)).toBeNull();
  });

  it("honours hideClaudeModels on the agy tab", () => {
    const agyAccount = okAccount("agy", [
      win("Claude 5h", 95),
      win("Gemini 5h", 20),
    ]);
    const machines = [
      machine("main", [agyAccount]),
      machine("worker", [okAccount("agy", [win("Gemini 5h", 60)])]),
    ];
    expect(H.freestMachine(machines, "agy", true).machine.id).toBe("main");
    expect(H.freestMachine(machines, "agy", false).machine.id).toBe("worker");
  });
});

describe("PLUG-437 logical quota identity and availability", () => {
  const keyed = (
    providerId: string,
    accountKey: string | null,
    pct: number,
    observedAt: number | null,
    extra: Record<string, unknown> = {},
  ) => okAccount(
    providerId,
    [win("Weekly limit", pct)],
    "Team",
    `${providerId}:${accountKey ?? "unknown"}:${pct}:${observedAt ?? "none"}`,
    { accountKey, observedAt, ...extra },
  );

  it("merges one known accountKey across machines into one quota with newest windows and two availability entries", () => {
    const key = "anthropic:account:00000000-0000-4000-8000-000000000001";
    const server = machine("server", [keyed("claude-code", key, 20, 1000)], "connected", { server: true, displayName: "S" });
    const worker = machine("worker", [keyed("claude-code", key, 70, 2000)], "connected", { displayName: "W" });

    const quotas = H.buildLogicalQuotas([worker, server], "claude-code", false);
    expect(quotas).toHaveLength(1);
    expect(quotas[0].entries.map((entry: any) => entry.machine.id)).toEqual(["server", "worker"]);
    expect(quotas[0].windows.map((w: Window_) => w.usedPercent)).toEqual([70]);
    expect(quotas[0].windowsDimmed).toBe(false);
  });

  it("computes provider tab tone from logical quota windows instead of raw machine rows", () => {
    const key = "anthropic:account:tab-tone";
    const row = (pct: number, observedAt: number) => keyed("claude-code", key, pct, observedAt);
    const machines = [
      machine("server", [row(70, 1000)], "connected", { server: true }),
      machine("worker", [row(20, 2000)], "connected"),
    ];
    expect(H.logicalProviderTabTone(machines, "claude-code", false)).toBeNull();

    const olderHigh = [
      machine("server", [row(90, 1000)], "connected", { server: true }),
      machine("worker", [row(20, 2000)], "connected"),
    ];
    expect(H.logicalProviderTabTone(olderHigh, "claude-code", false)).toBeNull();

    const control = [
      machine("server", [row(70, 1000)], "connected", { server: true }),
      machine("worker", [row(85, 2000)], "connected"),
    ];
    expect(H.logicalProviderTabTone(control, "claude-code", false)).toBe("warning");
  });

  it("excludes stale and offline duplicate observations from provider tab tone", () => {
    const key = "anthropic:account:tab-tone-stale";
    const fresh = machine("worker", [keyed("claude-code", key, 20, 1000)], "connected");
    const staleRow = {
      ...keyed("claude-code", key, 95, 3000),
      warning: "Данные устарели",
    };
    const staleMachines = [
      machine("server", [staleRow], "connected", { server: true }),
      fresh,
    ];
    expect(H.logicalProviderTabTone(staleMachines, "claude-code", false)).toBeNull();

    const offlineMachines = [
      machine("server", [keyed("claude-code", key, 95, 3000)], "disconnected", { server: true }),
      fresh,
    ];
    expect(H.logicalProviderTabTone(offlineMachines, "claude-code", false)).toBeNull();
    expect(H.logicalProviderTabTone([offlineMachines[0]], "claude-code", false)).toBeNull();
  });

  it("keeps different known keys separate even when labels match, and keys are scoped by provider", () => {
    const machines = [
      machine("server", [
        keyed("claude-code", "anthropic:account:a", 10, 1000, { accountLabel: "Same label" }),
        keyed("claude-code", "anthropic:account:b", 20, 1000, { accountLabel: "Same label" }),
      ], "connected", { server: true }),
    ];
    expect(H.buildLogicalQuotas(machines, "claude-code", false)).toHaveLength(2);

    const mixed = [
      machine("server", [
        keyed("claude-code", "shared-key", 10, 1000),
        keyed("codex", "shared-key", 30, 1000),
      ], "connected", { server: true }),
    ];
    expect(H.buildLogicalQuotas(mixed, "claude-code", false)).toHaveLength(1);
    expect(H.buildLogicalQuotas(mixed, "codex", false)).toHaveLength(1);
  });

  it("never merges null, missing, empty, or whitespace keys, even for equal ids and labels", () => {
    const row = (machineId: string, extra: Record<string, unknown>) => ({
      ...okAccount("codex", [win("Weekly limit", 10)], "Team", "same-id"),
      accountLabel: "same label",
      ...extra,
    });
    const machines = [
      machine("server", [
        row("server", {}),
        row("server", { accountKey: null }),
        row("server", { accountKey: "" }),
        row("server", { accountKey: "   " }),
        row("server", { accountKey: "openai:chatgpt:known" }),
      ], "connected", { server: true }),
      machine("worker", [row("worker", {})], "connected"),
    ];

    const quotas = H.buildLogicalQuotas(machines, "codex", false);
    expect(quotas).toHaveLength(6);
    expect(quotas.filter((q: any) => q.key.startsWith("known:"))).toHaveLength(1);
    expect(quotas.filter((q: any) => q.key.startsWith("unknown:"))).toHaveLength(5);
  });

  it("uses fresh windows when the same quota is stale on another machine and keeps the stale availability entry", () => {
    const key = "openai:chatgpt:shared";
    const stale = {
      ...keyed("codex", key, 80, 3000),
      warning: "Данные устарели",
    };
    const machines = [
      machine("server", [stale], "connected", { server: true }),
      machine("worker", [keyed("codex", key, 50, 1000)], "connected"),
    ];

    const quotas = H.buildLogicalQuotas(machines, "codex", false);
    expect(quotas).toHaveLength(1);
    expect(quotas[0].windows[0].usedPercent).toBe(50);
    expect(quotas[0].windowsDimmed).toBe(false);
    expect(quotas[0].entries).toHaveLength(2);
    expect(H.logicalEntryState(quotas[0].entries[0]).text).toBe("Данные устарели");
    expect(H.machineWorstPct(machines[0], "codex", false, machines)).toBeNull();
    expect(H.machineWorstPct(machines[1], "codex", false, machines)).toBe(50);
  });

  it("uses fresh windows when the same quota has only an offline snapshot or an error on the other machine", () => {
    const key = "openai:chatgpt:fresh-wins";
    const offlineSnapshot = machine("server", [keyed("codex", key, 80, 3000)], "disconnected", { server: true });
    const freshWorker = machine("worker", [keyed("codex", key, 50, 1000)], "connected");
    let quotas = H.buildLogicalQuotas([offlineSnapshot, freshWorker], "codex", false);
    expect(quotas[0].windows[0].usedPercent).toBe(50);
    expect(quotas[0].windowsDimmed).toBe(false);
    expect(H.logicalEntryState(quotas[0].entries[0]).text).toBe("Машина недоступна");

    const errorRow = {
      ...keyed("codex", key, 90, 3000),
      usage: { status: "error", message: "Native: quota endpoint failed" },
    };
    const errorServer = machine("server", [errorRow], "connected", { server: true });
    quotas = H.buildLogicalQuotas([errorServer, freshWorker], "codex", false);
    expect(quotas[0].windows[0].usedPercent).toBe(50);
    expect(H.logicalEntryState(quotas[0].entries[0]).text).toBe("Native: quota endpoint failed");
    expect(H.machineWorstPct(errorServer, "codex", false, [errorServer, freshWorker])).toBeNull();
  });

  it("keeps offline status and stale warning together when another machine provides fresh windows", () => {
    const key = "openai:chatgpt:offline-warning-fresh";
    const offlineWarned = {
      ...keyed("codex", key, 80, 3000),
      warning: "Данные устарели",
    };
    const machines = [
      machine("server", [offlineWarned], "disconnected", { server: true }),
      machine("worker", [keyed("codex", key, 50, 1000)], "connected"),
    ];

    const quotas = H.buildLogicalQuotas(machines, "codex", false);
    expect(quotas[0].windows[0].usedPercent).toBe(50);
    expect(quotas[0].windowsDimmed).toBe(false);
    const state = H.logicalEntryState(quotas[0].entries[0]);
    expect(state.text).toBe("Машина недоступна");
    expect(state.parts.map((part: any) => part.text)).toEqual([
      "Машина недоступна",
      "Данные устарели",
    ]);
    expect(state.parts[1].tone).toBe("amber");
  });

  it("keeps a resource error and source warning together on an online machine", () => {
    const key = "openai:chatgpt:error-warning";
    const errorWarned = {
      ...keyed("codex", key, 90, 3000),
      usage: { status: "error", message: "Native: quota endpoint failed" },
      warning: "Usage could not be refreshed. Showing last known data.",
    };
    const quotas = H.buildLogicalQuotas([
      machine("server", [errorWarned], "connected", { server: true }),
    ], "codex", false);

    const state = H.logicalEntryState(quotas[0].entries[0]);
    expect(state.parts.map((part: any) => part.text)).toEqual([
      "Native: quota endpoint failed",
      "Usage could not be refreshed. Showing last known data.",
    ]);
    expect(state.parts[1].tone).toBe("amber");
  });

  it("orders simultaneous machine, resource, and source diagnostics without suppression", () => {
    const key = "openai:chatgpt:triple-diagnostic";
    const offlineErrorWarned = {
      ...keyed("codex", key, 90, 3000),
      usage: { status: "error", message: "Native: quota endpoint failed" },
      warning: "Данные устарели",
    };
    const quotas = H.buildLogicalQuotas([
      machine("server", [offlineErrorWarned], "disconnected", { server: true }),
    ], "codex", false);

    const state = H.logicalEntryState(quotas[0].entries[0]);
    expect(state.parts.map((part: any) => part.text)).toEqual([
      "Машина недоступна",
      "Native: quota endpoint failed",
      "Данные устарели",
    ]);
  });

  it("counts a shared quota once: both footers use 70%, no hint for identical sets, then separate 90% recommends the 70% machine", () => {
    const key = "anthropic:account:shared";
    const makePair = (withExtra: boolean) => [
      machine("server", [
        keyed("claude-code", key, 20, 1000),
        ...(withExtra ? [keyed("claude-code", "anthropic:account:server-only", 90, 1000)] : []),
      ], "connected", { server: true }),
      machine("worker", [keyed("claude-code", key, 70, 2000)], "connected"),
    ];

    const identical = makePair(false);
    expect(H.machineWorstPct(identical[0], "claude-code", false, identical)).toBe(70);
    expect(H.machineWorstPct(identical[1], "claude-code", false, identical)).toBe(70);
    expect(H.freestMachine(identical, "claude-code", false)).toBeNull();

    const distinct = makePair(true);
    expect(H.machineWorstPct(distinct[0], "claude-code", false, distinct)).toBe(90);
    expect(H.machineWorstPct(distinct[1], "claude-code", false, distinct)).toBe(70);
    const best = H.freestMachine(distinct, "claude-code", false);
    expect(best.machine.id).toBe("worker");
    expect(best.freePct).toBe(30);
  });

  it("keeps card order A, B, C, U stable when percentages and observedAt change", () => {
    const scenario = (shift: number) => [
      machine("server", [
        keyed("codex", "key-A", 10 + shift, 1000 + shift),
        keyed("codex", "key-B", 20 + shift, 2000 + shift),
      ], "connected", { server: true }),
      machine("worker", [
        keyed("codex", "key-B", 30 + shift, 3000 + shift),
        keyed("codex", "key-C", 40 + shift, 4000 + shift),
        keyed("codex", null, 50 + shift, 5000 + shift, { id: "unknown-row" }),
      ], "connected"),
    ];
    const orderOf = (machines: any[]) => H.buildLogicalQuotas(machines, "codex", false)
      .map((q: any) => q.entries[0].account.accountKey ?? "unknown");

    const first = orderOf(scenario(0));
    expect(first).toEqual(["key-A", "key-B", "key-C", "unknown"]);
    expect(orderOf(scenario(17))).toEqual(first);

    const quotas = H.buildLogicalQuotas(scenario(0), "codex", false);
    const b = quotas.find((q: any) => q.entries[0].account.accountKey === "key-B");
    expect(b.entries.map((entry: any) => entry.machine.id)).toEqual(["server", "worker"]);
  });

  it("marks offline-only and warning-only windows dimmed and excludes them from current calculations", () => {
    const offline = machine("server", [keyed("codex", "key-offline", 80, 1000)], "disconnected", {
      server: true,
      updatedAtMs: Date.now() - 10 * 60000,
    });
    const offlineQuota = H.buildLogicalQuotas([offline], "codex", false)[0];
    expect(offlineQuota.windowsDimmed).toBe(true);
    expect(offlineQuota.windows[0].usedPercent).toBe(80);

    const warnedRow = { ...keyed("codex", "key-warning", 60, 1000), warning: "Данные устарели" };
    const warned = machine("server", [warnedRow], "connected", { server: true });
    const warnedQuota = H.buildLogicalQuotas([warned], "codex", false)[0];
    expect(warnedQuota.windowsDimmed).toBe(true);
    expect(H.freestMachine([warned, machine("worker", [keyed("codex", "other", 20, 1000)])], "codex", false)).toBeNull();
  });

  it("renders dimmed fallback windows at opacity .55 with a machine source line, amber for warning", () => {
    const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
    const names = [
      "offlineMachineText",
      "sortUsageWindows",
      "machineSpecificPlanLabel",
      "logicalEntryState",
      "logicalEntryMarks",
      "LogicalAvailabilityList",
      "LogicalQuotaCard",
    ];
    const body = names.map((name) => extractFunctionSource(bundle, name)).join("\n");
    const renderCard = (quota: any) => {
      const fn = new Function("quota", `
        const p = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
        const A = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
        const w = (...args) => args.filter(Boolean).join(" ");
        const qm = (props) => ({ type: "qm", props });
        ${body}
        return LogicalQuotaCard({ quota, snapshot: {} });
      `);
      return fn(quota);
    };
    const walk = (node: any, predicate: (n: any) => boolean): any[] => {
      if (!node || typeof node !== "object") return [];
      if (Array.isArray(node)) return node.flatMap((item) => walk(item, predicate));
      return [
        ...(predicate(node) ? [node] : []),
        ...walk(node.props?.children, predicate),
      ];
    };

    const offlineRow = {
      ...okAccount("codex", [win("Weekly limit", 80)], "Team", "offline-row"),
      accountKey: "key-offline-render",
      observedAt: 1000,
    };
    const offlineMachine = machine("server", [offlineRow], "disconnected", {
      server: true,
      displayName: "Server",
      updatedAtMs: null,
    });
    const offlineQuota = H.buildLogicalQuotas([offlineMachine], "codex", false)[0];
    const offlineOut = renderCard(offlineQuota);
    expect(walk(offlineOut, (n) => n.props?.style?.opacity === 0.55)).toHaveLength(1);
    expect(walk(offlineOut, (n) => n.props?.children === "Server: Машина недоступна").length).toBeGreaterThanOrEqual(1);

    const warnedRow = {
      ...okAccount("codex", [win("Weekly limit", 60)], "Team", "warned-row"),
      accountKey: "key-warning-render",
      observedAt: 1000,
      warning: "Данные устарели",
    };
    const warnedMachine = machine("server", [warnedRow], "connected", { server: true, displayName: "Server" });
    const warnedQuota = H.buildLogicalQuotas([warnedMachine], "codex", false)[0];
    const warnedOut = renderCard(warnedQuota);
    expect(walk(warnedOut, (n) => n.props?.style?.opacity === 0.55)).toHaveLength(1);
    const sourceLines = walk(warnedOut, (n) => n.props?.children === "Server: Данные устарели");
    expect(sourceLines.length).toBeGreaterThanOrEqual(1);
    expect(sourceLines.some((n) => String(n.props.className).includes("text-amber-500"))).toBe(true);

    const sharedKey = "key-offline-warning-fresh-render";
    const combinedOfflineRow = {
      ...okAccount("codex", [win("Weekly limit", 80)], "Team", "combined-offline-row"),
      accountKey: sharedKey,
      observedAt: 3000,
      warning: "Данные устарели",
    };
    const combinedFreshRow = {
      ...okAccount("codex", [win("Weekly limit", 50)], "Team", "combined-fresh-row"),
      accountKey: sharedKey,
      observedAt: 1000,
    };
    const combinedOfflineMachine = machine("server", [combinedOfflineRow], "disconnected", {
      server: true,
      displayName: "Server",
      updatedAtMs: null,
    });
    const combinedFreshMachine = machine("worker", [combinedFreshRow], "connected", { displayName: "Worker" });
    const combinedQuota = H.buildLogicalQuotas([combinedOfflineMachine, combinedFreshMachine], "codex", false)[0];
    expect(combinedQuota.windows[0].usedPercent).toBe(50);
    expect(combinedQuota.windowsDimmed).toBe(false);
    const combinedOut = renderCard(combinedQuota);
    expect(walk(combinedOut, (n) => n.props?.children === "Машина недоступна").length).toBeGreaterThanOrEqual(1);
    const warningLines = walk(combinedOut, (n) => n.props?.children === "Данные устарели");
    expect(warningLines.length).toBeGreaterThanOrEqual(1);
    expect(warningLines.some((n) => String(n.props.className).includes("text-amber-500"))).toBe(true);
    expect(walk(combinedOut, (n) => n.props?.children === "Server: Данные устарели")).toHaveLength(0);
  });

  it("ignores machine-specific plan labels for the tariff and falls back to the first non-machine ok planLabel", () => {
    const rotated = keyed("codex", "key-plan", 80, 2000, {}, );
    rotated.usage.planLabel = "Out of rotation";
    const noWindows = {
      ...okAccount("codex", [], "Max", "codex:no-windows"),
      accountKey: "key-plan",
      observedAt: 1000,
    };
    const machines = [
      machine("server", [rotated], "connected", { server: true }),
      machine("worker", [noWindows], "connected"),
    ];
    const quota = H.buildLogicalQuotas(machines, "codex", false)[0];
    expect(quota.planLabel).toBe("Max");
    expect(H.logicalEntryMarks(quota.entries[0])).toContain("Out of rotation");

    const onlyRotated = H.buildLogicalQuotas([machines[0]], "codex", false)[0];
    expect(onlyRotated.planLabel).toBeNull();
  });

  it("returns machine status rows only for offline/error machines without any availability entry", () => {
    const quotaRow = keyed("claude-code", "key-status", 20, 1000);
    const offlineEmpty = machine("offline-empty", [], "disconnected");
    const brokenOnline = machine("broken-online", [], "connected", { error: "host rpc failed" });
    const offlineWithSnapshot = machine("offline-snapshot", [quotaRow], "disconnected");
    const healthy = machine("healthy", [keyed("claude-code", "key-healthy", 30, 1000)], "connected");
    const machines = [offlineEmpty, brokenOnline, offlineWithSnapshot, healthy];
    const quotas = H.buildLogicalQuotas(machines, "claude-code", false);

    expect(H.machinesNeedingStatusRows(machines, quotas, "claude-code").map((m: any) => m.id)).toEqual([
      "offline-empty",
      "broken-online",
    ]);
  });
});

describe("PLUG-437 settings all-machines logical cards", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  const renderSettingsAll = (machines: any[]) => {
    const names = [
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
      "providerTabsFor",
      "SettingsAllMachineProviders",
    ];
    const body = names.map((name) => extractFunctionSource(bundle, name)).join("\n");
    const fn = new Function("machines", `
      const useHideClaude = () => [false, () => {}];
      const p = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
      const A = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
      const MachineStatusRow = (props) => ({ type: "MachineStatusRow", props });
      const SettingsLogicalQuotaCard = (props) => ({ type: "SettingsLogicalQuotaCard", props });
      ${body}
      return SettingsAllMachineProviders({ machines, loading: false, error: null });
    `);
    return fn(machines);
  };

  const findNodes = (node: any, predicate: (n: any) => boolean): any[] => {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap((item) => findNodes(item, predicate));
    return [
      ...(predicate(node) ? [node] : []),
      ...findNodes(node.props?.children, predicate),
    ];
  };

  it("renders one settings card per logical quota with availability entries and machine rows above providers", () => {
    const key = "anthropic:account:settings-shared";
    const row = (pct: number, observedAt: number, id: string) => ({
      ...okAccount("claude-code", [win("Weekly limit", pct)], "Max", id),
      accountKey: key,
      observedAt,
    });
    const machines = [
      machine("server", [row(20, 1000, "server-claude")], "connected", { server: true, displayName: "Server" }),
      machine("worker", [row(70, 2000, "worker-claude")], "connected", { displayName: "Worker" }),
      machine("offline-empty", [], "disconnected", { displayName: "Offline" }),
    ];

    const out = renderSettingsAll(machines);
    const cards = findNodes(out, (n) => n.type === "SettingsLogicalQuotaCard");
    expect(cards).toHaveLength(1);
    expect(cards[0].props.quota.entries.map((entry: any) => entry.machine.id)).toEqual(["server", "worker"]);
    expect(cards[0].props.quota.windows[0].usedPercent).toBe(70);

    const significant = findNodes(out, (n) => n.type === "MachineStatusRow" || n.type === "SettingsLogicalQuotaCard")
      .map((n) => n.type);
    expect(significant).toEqual(["MachineStatusRow", "SettingsLogicalQuotaCard"]);
    const rows = findNodes(out, (n) => n.type === "MachineStatusRow");
    expect(rows[0].props.machine.id).toBe("offline-empty");
  });

  it("keeps settings cards separate for different or unknown keys", () => {
    const keyedRow = (accountKey: string | null, id: string) => ({
      ...okAccount("claude-code", [win("Weekly limit", 20)], "Max", id),
      accountKey,
      observedAt: 1000,
    });
    const machines = [
      machine("server", [
        keyedRow("anthropic:account:a", "row-a"),
        keyedRow(null, "row-unknown"),
      ], "connected", { server: true }),
      machine("worker", [keyedRow("anthropic:account:b", "row-b")], "connected"),
    ];

    const out = renderSettingsAll(machines);
    const cards = findNodes(out, (n) => n.type === "SettingsLogicalQuotaCard");
    expect(cards).toHaveLength(3);
  });
});

describe("PLUG-411 footer strip model", () => {
  it("is hidden by default (footerMachines off) or below two machines, and always visible when footerMachines is on", () => {
    const two = [machine("main", []), machine("worker", [])];
    expect(H.shouldShowFooterStrip(false, false, two)).toBe(false);
    expect(H.shouldShowFooterStrip(true, true, two)).toBe(true);
    expect(H.shouldShowFooterStrip(true, false, [machine("main", [])])).toBe(false);
    expect(H.shouldShowFooterStrip(true, false, two)).toBe(true);
  });

  it("machineWorstPct reports the worst visible window per machine", () => {
    const m = machine("main", [
      okAccount("agy", [win("Claude 5h", 95), win("Gemini 5h", 40)]),
      okAccount("claude-code", [win("Weekly limit", 55)]),
    ]);
    expect(H.machineWorstPct(m, "agy", true, [m])).toBe(40);
    expect(H.machineWorstPct(m, "agy", false, [m])).toBe(95);
    expect(H.machineWorstPct(m, "claude-code", true, [m])).toBe(55);
    expect(H.machineWorstPct(m, "codex", true, [m])).toBeNull();
  });

  it("machineWorstPct excludes warned/stale accounts from current calculations, like freestMachine", () => {
    const staleAcct = {
      ...okAccount("codex", [win("5h limit", 72)]),
      warning: "Данные устарели",
    };
    const m = machine("remote", [staleAcct]);
    expect(H.machineWorstPct(m, "codex", false, [m])).toBeNull();

    const machines = [
      machine("main", [okAccount("codex", [win("5h limit", 30)])]),
      m,
    ];
    expect(H.freestMachine(machines, "codex", false)).toBeNull();
  });
});

describe("PLUG-411 offlineMachineText", () => {
  it("renders bare text without a timestamp and minutes-ago otherwise", () => {
    expect(H.offlineMachineText(machine("worker", [], "disconnected"))).toBe("Машина недоступна");
    const tenMinAgo = Date.now() - 10 * 60000;
    expect(
      H.offlineMachineText(machine("worker", [], "disconnected", { updatedAtMs: tenMinAgo })),
    ).toBe("Машина недоступна · данные 10 мин назад");
  });
});

describe("PLUG-411 offline machine cold-start sections visibility (#2127 Item 1)", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
  const srcMachineSectionAll = extractFunctionSource(bundle, "MachineSectionAll");
  const srcSettingsMachineSection = extractFunctionSource(bundle, "SettingsMachineSection");
  const srcMachineProviderAccounts = extractFunctionSource(bundle, "machineProviderAccounts");
  const srcOfflineMachineText = extractFunctionSource(bundle, "offlineMachineText");
  const srcMachineStatusRow = extractFunctionSource(bundle, "MachineStatusRow");

  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const makeComponents = new Function(`
    const A = (type, props) => typeof type === "function" ? type(props) : ({ type, props });
    const p = (type, props) => typeof type === "function" ? type(props) : ({ type, props });
    const MachineSectionHeader = (props) => ({ type: "Header", props });
    const UsageAccountCard = (props) => ({ type: "Card", props });
    const ClaudeKeyToggle = () => ({ type: "Toggle" });
    const Rm = (props) => ({ type: "Rm", props });
    ${srcMachineProviderAccounts}
    ${srcOfflineMachineText}
    ${srcMachineStatusRow}
    ${srcMachineSectionAll}
    ${srcSettingsMachineSection}
    return { MachineSectionAll, SettingsMachineSection };
  `);
  const C = makeComponents();

  it("SettingsMachineSection renders for offline machine even with empty providers and null updatedAtMs", () => {
    const offlineEmpty = machine("worker", [], "disconnected", { server: false, updatedAtMs: null });
    const section = C.SettingsMachineSection({ machine: offlineEmpty, loading: false, error: null });
    expect(section).not.toBeNull();
    expect(section.type).toBe("div");
  });

  it("MachineSectionAll renders offline state for cold-start offline machine on multi-machine providers", () => {
    const offlineEmpty = machine("worker", [], "disconnected", { server: false, updatedAtMs: null });
    const section = C.MachineSectionAll({ machine: offlineEmpty, providerId: "codex", snapshot: {} });
    expect(section).not.toBeNull();
    expect(section.type).toBe("section");
  });

  it("MachineSectionAll excludes server-only providers (agy, acp-argon) on non-server machines", () => {
    const offlineEmptyRemote = machine("worker", [], "disconnected", { server: false, updatedAtMs: null });
    expect(C.MachineSectionAll({ machine: offlineEmptyRemote, providerId: "agy", snapshot: {} })).toBeNull();
    expect(C.MachineSectionAll({ machine: offlineEmptyRemote, providerId: "acp-argon", snapshot: {} })).toBeNull();

    const offlineEmptyServer = machine("main", [], "disconnected", { server: true, updatedAtMs: null });
    expect(C.MachineSectionAll({ machine: offlineEmptyServer, providerId: "agy", snapshot: {} })).not.toBeNull();
  });

  it("MachineSectionAll excludes synthetic source: entries", () => {
    const sourceEntry = machine("source:pool", [], "disconnected", { server: false });
    expect(C.MachineSectionAll({ machine: sourceEntry, providerId: "codex", snapshot: {} })).toBeNull();
  });
});

describe("PLUG-411 disclosure register control contract (#2127 non-blocker)", () => {
  it("bundle registers disclosure and strip button calls .toggle()", () => {
    const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
    // Verify register is called for usage disclosure
    expect(bundle).toContain('register({kind:"disclosure",id:"usage"');
    // Verify FooterMachinesStrip uses .toggle?.() safely
    expect(bundle).toContain("usageDisclosureCtl?.toggle?.()");
  });
});

describe("PLUG-411 Fix 1: footer search priority and maxRight container skipping", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  it("prioritizes [data-testid=\"sidebar-footer-body\"] over [data-sidebar=\"footer\"] and fallback", () => {
    expect(bundle).toContain(
      'document.querySelector(\'[data-testid="sidebar-footer-body"]\')??document.querySelector(\'[data-sidebar="footer"]\')??document.querySelector(\'footer,[class*="sidebar-footer"]\')',
    );

    const resolveFooter = (elements: Record<string, any>) =>
      elements['[data-testid="sidebar-footer-body"]'] ??
      elements['[data-sidebar="footer"]'] ??
      elements['footer,[class*="sidebar-footer"]'];

    const bodyEl = { name: "footer-body" };
    const sidebarEl = { name: "sidebar-footer" };
    const fallbackEl = { name: "fallback" };

    expect(resolveFooter({
      '[data-testid="sidebar-footer-body"]': bodyEl,
      '[data-sidebar="footer"]': sidebarEl,
      'footer,[class*="sidebar-footer"]': fallbackEl,
    })).toBe(bodyEl);

    expect(resolveFooter({
      '[data-sidebar="footer"]': sidebarEl,
      'footer,[class*="sidebar-footer"]': fallbackEl,
    })).toBe(sidebarEl);

    expect(resolveFooter({
      'footer,[class*="sidebar-footer"]': fallbackEl,
    })).toBe(fallbackEl);
  });

  it("skips containers holding buttons/links and elements inside usage-pro or row", () => {
    expect(bundle).toContain(
      "l.contains(it)||it===row||it.contains(row)||it.closest?.('[data-bb-plugin=\"usage-pro\"]')||it.querySelector?.('button,a,[role=\"button\"]')",
    );

    const strip = {
      contains: (el: any) => el.inStrip === true,
    };
    const row = {
      contains: (el: any) => el.isRowChild === true,
    };

    const isSkipped = (it: any) =>
      strip.contains(it) ||
      it === row ||
      it.contains?.(row) ||
      it.closest?.('[data-bb-plugin="usage-pro"]') ||
      it.querySelector?.('button,a,[role="button"]');

    // 1. Element inside strip
    expect(isSkipped({ inStrip: true })).toBeTruthy();
    // 2. Row itself
    expect(isSkipped(row)).toBeTruthy();
    // 3. Row ancestor
    expect(isSkipped({ contains: (el: any) => el === row })).toBeTruthy();
    // 4. Element inside usage-pro
    expect(isSkipped({ closest: (sel: string) => sel === '[data-bb-plugin="usage-pro"]' ? {} : null })).toBeTruthy();
    // 5. Container containing a button (like UL with buttons)
    expect(isSkipped({ querySelector: (sel: string) => sel.includes("button") ? {} : null })).toBeTruthy();
    // 6. Real leaf button: NOT skipped
    expect(isSkipped({
      inStrip: false,
      closest: () => null,
      querySelector: () => null,
    })).toBeFalsy();
  });
});

describe("PLUG-411 Fix 2: strip toggle and title", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  it("sets strip title to 'Лимиты всех машин — открыть/закрыть панель'", () => {
    expect(bundle).toContain('title:"Лимиты всех машин — открыть/закрыть панель"');
  });

  it("triggers usageDisclosureCtl?.toggle?.() on onClick and Enter/Space keyDown", () => {
    expect(bundle).toContain("onClick:()=>usageDisclosureCtl?.toggle?.()");
    expect(bundle).toContain('(l.key==="Enter"||l.key===" ")&&(l.preventDefault(),usageDisclosureCtl?.toggle?.())');
  });
});

describe("PLUG-411 Fix 3: panel click-outside capture listener", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  it("registers pointerdown capture listener in Qm and closes disclosure on click outside", () => {
    expect(bundle).toContain('document.addEventListener("pointerdown",h,!0)');
    expect(bundle).toContain('document.removeEventListener("pointerdown",h,!0)');

    let closed = false;
    const usageDisclosureCtl = { close: () => { closed = true; } };

    const shouldIgnoreClick = (target: any) => {
      if (!target.isConnected) return true;
      if (target.closest?.('[data-bb-plugin="usage-pro"],.usage-pro-machines-strip,[data-testid="plugin-sidebar-footer-item-usage-pro-usage"],[role="menu"],[role="listbox"],[role="dialog"],[data-radix-popper-content-wrapper]')) {
        return true;
      }
      return false;
    };

    const handleClick = (ev: { target: any }) => {
      if (shouldIgnoreClick(ev.target)) return;
      usageDisclosureCtl.close();
    };

    // Click outside: should close
    closed = false;
    handleClick({ target: { isConnected: true, closest: () => null } });
    expect(closed).toBe(true);

    // Click inside panel: should NOT close
    closed = false;
    handleClick({ target: { isConnected: true, closest: (sel: string) => sel.includes("usage-pro") ? {} : null } });
    expect(closed).toBe(false);

    // Click inside machines strip: should NOT close
    closed = false;
    handleClick({ target: { isConnected: true, closest: (sel: string) => sel.includes(".usage-pro-machines-strip") ? {} : null } });
    expect(closed).toBe(false);

    // Click inside radix popper portal or menu: should NOT close
    closed = false;
    handleClick({ target: { isConnected: true, closest: (sel: string) => sel.includes("popper") ? {} : null } });
    expect(closed).toBe(false);

    // Disconnected target: should NOT close
    closed = false;
    handleClick({ target: { isConnected: false, closest: () => null } });
    expect(closed).toBe(false);
  });
});

describe("PLUG-411 Fix 4: ClaudeKeyToggle hides switcher when available is false", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  it("bundle initializes available: false and returns null when !st.available", () => {
    expect(bundle).toContain("let[st,setSt]=G({available:false,enabled:null,busy:false,failed:false})");
    expect(bundle).toContain("if(!st.available)return null");
    expect(bundle).toContain("setSt(s=>({...s,available:false}))");
  });

  it("ClaudeKeyToggle returns null when available is false and renders when available is true", () => {
    const srcClaudeKeyToggle = extractFunctionSource(bundle, "ClaudeKeyToggle");
    const makeToggle = (stState: any) => {
      const fn = new Function(`
        const G = () => [${JSON.stringify(stState)}, () => {}];
        const J = (cb) => cb;
        const pu = () => {};
        const p = (type, props) => ({ type, props });
        const A = (type, props) => ({ type, props });
        const K = () => null;
        const w = (...args) => args.filter(Boolean).join(" ");
        const CLAUDE_KEY_HINT = "hint";
        const CLAUDE_KEY_POLL_MS = 10000;
        const claudeKeyRpc = async () => ({});
        ${srcClaudeKeyToggle}
        return ClaudeKeyToggle();
      `);
      return fn();
    };

    expect(makeToggle({ available: false, enabled: true, busy: false, failed: false })).toBeNull();
    const rendered = makeToggle({ available: true, enabled: true, busy: false, failed: false });
    expect(rendered).not.toBeNull();
    expect(rendered.type).toBe("div");
  });

  it("does not mutate on mount, polling, or initial click; confirming in modal calls set once with inverse enabled then re-reads status", async () => {
    const srcClaudeKeyToggle = extractFunctionSource(bundle, "ClaudeKeyToggle");
    const rpcCalls: { method: string; args?: any }[] = [];
    const stateLog: any[] = [];
    const stateBox = { value: { available: true, enabled: false, busy: false, failed: false } };

    const fn = new Function("stateBox", "stateLog", "rpcCalls", `
      let effects = [];
      let intervalCb = null;
      const refs = [];
      let refIdx = 0;
      const G = () => [stateBox.value, (next) => {
        stateBox.value = typeof next === "function" ? next(stateBox.value) : next;
        stateLog.push(stateBox.value);
      }];
      const tu = (init) => {
        const idx = refIdx++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx];
      };
      const Nu = () => "ck-test";
      const J = (cb) => cb;
      const pu = (cb) => { effects.push(cb); };
      const window = {
        setInterval: (cb) => { intervalCb = cb; return 1; },
        clearInterval: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const document = { visibilityState: "visible", body: {} };
      const jt = "Fragment";
      const Kl = (el) => el;
      const p = (type, props) => ({ type, props });
      const A = (type, props) => ({ type, props });
      const K = () => null;
      const w = (...args) => args.filter(Boolean).join(" ");
      const CLAUDE_KEY_HINT = "hint";
      const CLAUDE_KEY_POLL_MS = 10000;
      const claudeKeyListeners = new Set();
      const notifyClaudeKeyEnabled = () => {};
      const claudeKeyRpc = async (method, args) => {
        rpcCalls.push({ method, args });
        if (method === "claudeKey.status") return { available: true, enabled: false, settingsReadable: true };
        if (method === "claudeKey.set") return { enabled: args.enabled, settingsReadable: true };
        throw new Error("unexpected RPC " + method);
      };
      ${srcClaudeKeyToggle}
      const render = () => { effects = []; refIdx = 0; return ClaudeKeyToggle(); };
      return {
        render,
        runMountEffect: () => effects[0]?.(),
        poll: () => intervalCb(),
      };
    `);
    const fixture = fn(stateBox, stateLog, rpcCalls);
    const rendered = fixture.render();
    expect(rendered).not.toBeNull();
    expect(rpcCalls).toHaveLength(0);

    fixture.runMountEffect();
    await Promise.resolve();
    await Promise.resolve();
    fixture.poll();
    fixture.poll();
    await Promise.resolve();
    await Promise.resolve();
    expect(rpcCalls.filter((call) => call.method === "claudeKey.set")).toHaveLength(0);
    expect(rpcCalls.filter((call) => call.method === "claudeKey.status").length).toBeGreaterThanOrEqual(1);

    const walk = (node: any, predicate: (n: any) => boolean): any[] => {
      if (!node || typeof node !== "object") return [];
      if (Array.isArray(node)) return node.flatMap((item) => walk(item, predicate));
      return [
        ...(predicate(node) ? [node] : []),
        ...walk(node.props?.children, predicate),
      ];
    };
    const switchButton = walk(rendered, (n) => n.props?.role === "switch")[0];
    expect(switchButton).toBeDefined();
    // Step 1: clicking the switch opens the confirmation modal without calling set
    switchButton.props.onClick();
    await Promise.resolve();
    expect(rpcCalls.filter((call) => call.method === "claudeKey.set")).toHaveLength(0);
    expect((stateBox.value as any).pending).toBe(true);

    // Step 2: confirming inside the modal calls set once and re-reads status
    const withModal = fixture.render();
    const confirmButton = walk(withModal, (n) => n.type === "button" && n.props?.children === "Переключить")[0];
    expect(confirmButton).toBeDefined();
    confirmButton.props.onClick();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const setCalls = rpcCalls.filter((call) => call.method === "claudeKey.set");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0].args).toEqual({ enabled: true });
    expect(stateLog.some((entry) => entry.busy === true)).toBe(true);
    expect(rpcCalls[rpcCalls.length - 1].method).toBe("claudeKey.status");
  });
});

describe("PLUG-411 review #2189: single getUsage in Vm settings", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
  const srcVm = extractFunctionSource(bundle, "Vm");
  const srcConfiguredMachines = extractFunctionSource(bundle, "configuredMachines");
  const srcAllMachinesSelected = extractFunctionSource(bundle, "allMachinesSelected");

  it("calls getUsage exactly once with providerId: null for multiple providers on refresh", async () => {
    const calls: any[] = [];
    let effectCb: any = null;

    const mockRpc = {
      call: vi.fn(async (method: string, args: any) => {
        calls.push({ method, args });
        return {
          machines: [
            machine("main", [okAccount("codex", [win("5h", 50)]), okAccount("claude-code", [win("7d", 30)])]),
            machine("worker", [okAccount("codex", [win("5h", 20)]), okAccount("claude-code", [win("7d", 40)])]),
            machine("offline-box", [], "disconnected"),
          ],
        };
      }),
    };

    const ctx: any = {
      rpc: mockRpc,
      stateVal: [],
    };

    const runVm = (isRefresh = false) => {
      const fn = new Function("ctx", "isRefresh", `
        let effectCbLocal = null;
        const window = { setInterval: () => 123, clearInterval: () => {} };
        const document = { visibilityState: "visible" };
        const Cl = () => ctx.rpc;
        const G = (init) => {
          if (Array.isArray(init)) {
            return [ctx.stateVal, (next) => { ctx.stateVal = typeof next === "function" ? next(ctx.stateVal) : next; }];
          }
          let v = init;
          return [v, (next) => { v = typeof next === "function" ? next(v) : next; }];
        };
        const tu = (init) => ({ current: init });
        const pu = (cb) => { effectCbLocal = cb; };
        const p = (type, props) => ({ type, props });
        const Jm = (props) => ({ type: "Jm", props });
        const ALL_MACHINES_ID = "all";
        const Cu = { data: null };
        const tt = (machines, id) => machines.find(m => m.id === id);
        ${srcConfiguredMachines}
        ${srcAllMachinesSelected}
        ${isRefresh ? srcVm.replace("[l,d]=G(0)", "[l,d]=G(1)") : srcVm}
        Vm();
        return effectCbLocal;
      `);
      return fn(ctx, isRefresh);
    };

    // 1. Initial mount load
    const cb1 = runVm(false);
    expect(cb1).toBeDefined();
    await cb1();
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("getUsage");
    expect(calls[0].args.providerId).toBeNull();
    expect(calls[0].args.force).toBe(false);

    // 2. Manual refresh with two providers (codex + claude-code)
    calls.length = 0;
    const cb2 = runVm(true);
    expect(cb2).toBeDefined();
    await cb2();
    // Crucial check: TWO providers on machines -> EXACTLY ONE request, NOT N+1!
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("getUsage");
    expect(calls[0].args.providerId).toBeNull();
    expect(calls[0].args.force).toBe(true);
    expect(calls[0].args.machineIds).toEqual(["main", "worker", "offline-box"]);
  });
});

describe("PLUG-411 audit: settings cards show stale-provider warning (Rm → Lm)", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
  const srcLm = extractFunctionSource(bundle, "Lm");
  const srcRm = extractFunctionSource(bundle, "Rm");

  const renderSettingsCard = (resource: any) => {
    const fn = new Function("resource", `
      // Invoke function components (like a real renderer) so Rm → Lm nests.
      const p = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props, key });
      const A = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props, key });
      const At = (props) => ({ type: "At", props });
      const w = (...args) => args.filter(Boolean).join(" ");
      const Nu = () => "settings-card-heading";
      const Nt = () => null;
      const Om = (props) => ({ type: "Om", props });
      ${srcLm}
      ${srcRm}
      return Rm({
        config: { name: "Codex", providerId: "codex", signInHint: "sign in", expiredHint: "expired", provider: { id: "codex" } },
        resources: [resource],
        isLoading: false,
        isError: false,
      });
    `);
    return fn(resource);
  };

  const findAmber = (node: any): any[] => {
    const hits: any[] = [];
    const walk = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.props) {
        if (typeof n.props.className === "string" && n.props.className.includes("text-amber-500")) hits.push(n);
        walk(n.props.children);
      }
    };
    walk(node);
    return hits;
  };

  it("renders the amber stale warning above the windows list", () => {
    const out = renderSettingsCard({
      id: "res-1",
      providerId: "codex",
      warning: "Данные устарели",
      usage: { status: "ok", accountEmail: null, planLabel: "Team", windows: [{ label: "Weekly limit", usedPercent: 15, resetsAt: null, cost: null }] },
    });
    const amber = findAmber(out);
    expect(amber).toHaveLength(1);
    expect(amber[0].props.children).toBe("Данные устарели");
  });

  it("renders the warning also when the card has no windows", () => {
    const out = renderSettingsCard({
      id: "res-1",
      providerId: "codex",
      warning: "Данные устарели",
      usage: { status: "ok", accountEmail: null, planLabel: "Team", windows: [] },
    });
    const amber = findAmber(out);
    expect(amber).toHaveLength(1);
    expect(amber[0].props.children).toBe("Данные устарели");
  });

  it("a healthy card renders no warning paragraph", () => {
    const out = renderSettingsCard({
      id: "res-1",
      providerId: "codex",
      warning: null,
      usage: { status: "ok", accountEmail: null, planLabel: "Team", windows: [{ label: "Weekly limit", usedPercent: 15, resetsAt: null, cost: null }] },
    });
    expect(findAmber(out)).toHaveLength(0);
  });

  it("Spec 9: an expired card shows its own sign-in command, not the tab's", () => {
    const out = renderSettingsCard({
      id: "agy:pi-ultra",
      providerId: "agy",
      warning: null,
      expiredHint: "pi auth login google-ai-ultra",
      usage: { status: "expired" },
    });
    expect(JSON.stringify(out)).toContain("pi auth login google-ai-ultra");
    expect(JSON.stringify(out)).not.toContain('"expiredHint":"expired"');
    // Settings draw the card without the section heading (§9 п. 3).
    expect(srcRm + extractFunctionSource(bundle, "SettingsAllMachineProviders")).not.toContain("PiUltraSection");
    expect(extractFunctionSource(bundle, "SettingsLogicalQuotaCard")).toContain("expiredHint:r?.expiredHint??e.expiredHint");
  });

  it("Rm forwards resource warning into Lm", () => {
    // The call site must pass warning — regression guard for the audit blocker.
    expect(srcRm).toContain("warning:u.warning??null");
  });
});

describe("PLUG-411 audit: failed source rows in the all-machines popover", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  const loadFailedSourceMachines = () => {
    const src = extractFunctionSource(bundle, "failedSourceMachines");
    return new Function(`${src}; return failedSourceMachines;`)() as (m: any) => any[];
  };

  it("selects only source: machines that carry an error", () => {
    const failedSourceMachines = loadFailedSourceMachines();
    const failedSource = machine("source:pool", [], "connected", {
      displayName: "Pool",
      error: "Pool: Usage resources could not be listed.",
    });
    const okSource = machine("source:native", [], "connected", { displayName: "Native" });
    const erroredHost = machine("worker", [], "connected", { error: "collect failed" });
    const healthy = machine("main", []);
    expect(failedSourceMachines([healthy, okSource, erroredHost, failedSource])).toEqual([failedSource]);
    expect(failedSourceMachines([healthy, erroredHost])).toEqual([]);
    expect(failedSourceMachines([])).toEqual([]);
    expect(failedSourceMachines(null)).toEqual([]);
  });

  const renderPopover = (opts: {
    machines: any[];
    selectedTab?: string | null;
    machineSelection?: string;
    isRefreshing?: boolean;
    error?: any;
  }) => {
    const srcYm = extractFunctionSource(bundle, "Ym");
    const srcConfiguredMachines = extractFunctionSource(bundle, "configuredMachines");
    const srcAllMachinesSelected = extractFunctionSource(bundle, "allMachinesSelected");
    const srcProviderTabsFor = extractFunctionSource(bundle, "providerTabsFor");
    const srcFailedSourceMachines = extractFunctionSource(bundle, "failedSourceMachines");
    const srcFreestMachine = extractFunctionSource(bundle, "freestMachine");
    const srcOfflineMachineText = extractFunctionSource(bundle, "offlineMachineText");
    const srcFormatWindowLabel = extractFunctionSource(bundle, "formatWindowLabel");
    const srcSortUsageWindows = extractFunctionSource(bundle, "sortUsageWindows");
    const srcMachineWorstPct = extractFunctionSource(bundle, "machineWorstPct");
    const srcAccountRotationWindows = extractFunctionSource(bundle, "accountRotationWindows");
    const srcLogicalProviderTabTone = extractFunctionSource(bundle, "logicalProviderTabTone");
    const srcNm = extractFunctionSource(bundle, "Nm");
    const srcPiUltraSection = extractFunctionSource(bundle, "PiUltraSection");
    const srcLogicalModel = [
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
      "machinesNeedingStatusRows",
    ].map((name) => extractFunctionSource(bundle, name)).join("\n");

    const fn = new Function("opts", `
      let selectedTabId = opts.selectedTab ?? null;
      let kt = opts.machineSelection ?? "all";
      const ALL_MACHINES_ID = "all";
      const W = { refreshFailed: "refreshFailed", loadFailed: "loadFailed", loading: "loading", noSources: "noSources" };
      const Ft = 120000;
      const c0 = (arr) => Array.isArray(arr) && arr.length > 0;
      const T4 = (d, U) => "disconnected";
      const P4 = (d) => "no-provider";
      const Nu = () => "test-id";
      const p0 = () => {};
      const J = (fn) => fn;
      const G = (init) => [init, () => {}];
      const pu = () => {};
      const Ou = (fn) => fn();
      const useHideClaude = () => [false, () => {}];
      const tt = (machines, id) => machines?.find(m => m.id === id);
      const w = (...args) => args.filter(Boolean).join(" ");
      const getHideClaude = () => false;
      const Nt = (props) => ({ type: "Nt", props });
      const Hm = (props) => ({ type: "Hm", props });
      const K = (props) => ({ type: "Icon", props });
      const M4 = (props) => ({ type: "M4", props });
      const MachineSectionAll = (props) => ({ type: "MachineSectionAll", props });
      const MachineStatusRow = (props) => ({ type: "MachineStatusRow", props });
      const LogicalQuotaCard = (props) => ({ type: "LogicalQuotaCard", props });
      const MachineSectionHeader = (props) => ({ type: "MachineSectionHeader", props });
      const UsageAccountCard = (props) => ({ type: "UsageAccountCard", props });
      const ClaudeKeyToggle = () => ({ type: "ClaudeKeyToggle" });
      const jt = "Fragment";
      const p = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
      const A = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });

      ${srcPiUltraSection}
      ${srcFormatWindowLabel}
      ${srcSortUsageWindows}
      ${srcLogicalModel}
      ${srcAccountRotationWindows}
      ${srcMachineWorstPct}
      ${srcFreestMachine}
      ${srcConfiguredMachines}
      ${srcAllMachinesSelected}
      ${srcProviderTabsFor}
      ${srcFailedSourceMachines}
      ${srcOfflineMachineText}
      ${srcLogicalProviderTabTone}
      ${srcNm}
      ${srcYm}

      const snapshot = {
        data: { machines: opts.machines },
        isRefreshing: opts.isRefreshing ?? false,
        error: opts.error ?? null,
      };

      return Ym({
        dismiss: () => {},
        snapshot,
        threadMachineId: "main",
        refreshEnabled: false,
      });
    `);
    return fn(opts);
  };

  const findNodes = (node: any, predicate: (n: any) => boolean): any[] => {
    const hits: any[] = [];
    const walk = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (predicate(n)) hits.push(n);
      if (n.props && n.props.children) walk(n.props.children);
    };
    walk(node);
    return hits;
  };

  const toneValues = (out: any) => findNodes(
    out,
    (n) => typeof n.props?.["data-provider-usage-tone"] === "string",
  ).map((n) => n.props["data-provider-usage-tone"]);

  it("renders failed source rows when provider tabs are present (g !== null) with no double prefix and healthy sections intact", () => {
    const machines = [
      machine("main", [okAccount("codex", [win("5h", 10)])], "connected", { displayName: "Main" }),
      machine("worker", [okAccount("codex", [win("5h", 20)])], "connected", { displayName: "Worker" }),
      machine("source:pool", [], "connected", {
        displayName: "Pool",
        error: "Pool: Connection failed",
      }),
      machine("source:argon", [], "connected", {
        displayName: "Argon",
        error: "Daemon timeout",
      }),
    ];

    const out = renderPopover({ machines });
    const errorRows = findNodes(out, (n) => n.type === "M4");
    expect(errorRows).toHaveLength(2);
    // Single prefix (no "Pool: Pool: Connection failed")
    expect(errorRows[0].props.message).toBe("Pool: Connection failed");
    // Prepended displayName if prefix was absent
    expect(errorRows[1].props.message).toBe("Argon: Daemon timeout");

    // Healthy quota cards are still rendered underneath as logical cards.
    const quotaCards = findNodes(out, (n) => n.type === "LogicalQuotaCard");
    expect(quotaCards).toHaveLength(2);
    expect(quotaCards[0].props.quota.entries[0].machine.id).toBe("main");
    expect(quotaCards[1].props.quota.entries[0].machine.id).toBe("worker");
  });

  it("Spec 9: draws the Pi Ultra allowance as its own section of the Google tab, in both modes", () => {
    const machines = [
      machine("main", [
        okAccount("agy", [win("Gemini 5h", 10)], "Pro", "agy:pool"),
        okAccount("agy", [win("Месячный лимит", 30)], "Ultra", "agy:pi-ultra"),
      ], "connected", { server: true, displayName: "Main" }),
      machine("worker", [], "connected", { displayName: "Worker" }),
    ];
    for (const [selection, cardType] of [["all", "LogicalQuotaCard"], ["main", "UsageAccountCard"]]) {
      const out = renderPopover({ machines, selectedTab: "agy", machineSelection: selection });
      const sections = findNodes(out, (n) => n.props?.["data-usage-section"] === "pi-ultra");
      expect(sections).toHaveLength(1);
      expect(JSON.stringify(sections[0])).toContain("Отдельный лимит для внешних приложений");
      expect(findNodes(sections[0], (n) => n.type === cardType)).toHaveLength(1);
      expect(findNodes(out, (n) => n.type === cardType)).toHaveLength(2);
    }
  });

  it("renders failed source rows when no provider tabs are available (g === null)", () => {
    const machines = [
      machine("main", [], "connected", { displayName: "Main" }),
      machine("worker", [], "connected", { displayName: "Worker" }),
      machine("source:pool", [], "connected", {
        displayName: "Pool",
        error: "Pool: All upstream gateways down",
      }),
    ];

    const out = renderPopover({ machines });
    const errorRows = findNodes(out, (n) => n.type === "M4");
    expect(errorRows).toHaveLength(1);
    expect(errorRows[0].props.message).toBe("Pool: All upstream gateways down");

    // Fallback empty text is rendered alongside failed source rows
    const emptyNotes = findNodes(out, (n) => n.type === "p" && n.props?.children === "noSources");
    expect(emptyNotes).toHaveLength(1);
  });

  it("renders one logical card for a shared key with two availability entries in the popover", () => {
    const key = "anthropic:account:shared-popover";
    const row = (pct: number, observedAt: number, suffix: string) => ({
      ...okAccount("claude-code", [win("Weekly limit", pct)], "Max", `claude-${suffix}`),
      accountKey: key,
      observedAt,
    });
    const machines = [
      machine("server", [row(20, 1000, "server")], "connected", { server: true, displayName: "Server" }),
      machine("worker", [row(70, 2000, "worker")], "connected", { displayName: "Worker" }),
    ];

    const out = renderPopover({ machines, selectedTab: "claude-code" });
    const cards = findNodes(out, (n) => n.type === "LogicalQuotaCard");
    expect(cards).toHaveLength(1);
    expect(cards[0].props.quota.entries.map((entry: any) => entry.machine.id)).toEqual(["server", "worker"]);
    expect(cards[0].props.quota.windows[0].usedPercent).toBe(70);
  });

  it("orders source errors, machine status rows, the freest hint, and logical cards", () => {
    const key = "claude:shared-order";
    const row = (providerId: string, accountKey: string, pct: number, observedAt: number, id: string) => ({
      ...okAccount(providerId, [win("Weekly limit", pct)], "Max", id),
      accountKey,
      observedAt,
    });
    const machines = [
      machine("server", [
        row("claude-code", key, 20, 1000, "server-shared"),
        row("claude-code", "claude:server-only", 90, 1000, "server-only"),
      ], "connected", { server: true, displayName: "Server" }),
      machine("worker", [row("claude-code", key, 70, 2000, "worker-shared")], "connected", { displayName: "Worker" }),
      machine("offline-empty", [], "disconnected", { displayName: "Offline" }),
      machine("broken-online", [], "connected", { displayName: "Broken", error: "host rpc failed" }),
      machine("offline-snapshot", [row("claude-code", key, 80, 500, "offline-shared")], "disconnected", { displayName: "Snapshot" }),
      machine("source:pool", [], "connected", { displayName: "Pool", error: "Pool: unavailable" }),
    ];

    const out = renderPopover({ machines, selectedTab: "claude-code" });
    const significant = findNodes(out, (n) =>
      n.type === "M4" || n.type === "MachineSectionAll" || n.type === "LogicalQuotaCard" ||
      (n.type === "div" && typeof n.props?.style?.background === "string"),
    ).map((n) => n.type === "div" ? "freest" : n.type);

    expect(significant).toEqual([
      "M4",
      "MachineSectionAll",
      "MachineSectionAll",
      "freest",
      "LogicalQuotaCard",
      "LogicalQuotaCard",
    ]);
    const statusRows = findNodes(out, (n) => n.type === "MachineSectionAll");
    expect(statusRows.map((n) => n.props.machine.id)).toEqual(["offline-empty", "broken-online"]);
    const cards = findNodes(out, (n) => n.type === "LogicalQuotaCard");
    expect(cards[0].props.quota.entries.map((entry: any) => entry.machine.id)).toEqual([
      "server",
      "worker",
      "offline-snapshot",
    ]);
  });

  it("wires the all-machines tab indicator to logical quotas and keeps raw tone for one selected machine", () => {
    const key = "anthropic:account:tab-tone-render";
    const row = (pct: number, observedAt: number, suffix: string) => ({
      ...okAccount("claude-code", [win("Weekly limit", pct)], "Max", `claude-tone-${suffix}`),
      accountKey: key,
      observedAt,
    });
    const machines = [
      machine("server", [row(90, 1000, "server")], "connected", { server: true, displayName: "Server" }),
      machine("worker", [row(20, 2000, "worker")], "connected", { displayName: "Worker" }),
    ];

    const allOut = renderPopover({ machines, selectedTab: "claude-code" });
    expect(toneValues(allOut)).toEqual([]);

    const singleOut = renderPopover({ machines, selectedTab: "claude-code", machineSelection: "server" });
    expect(toneValues(singleOut)).toEqual(["warning"]);
  });

  it("places exactly one Claude billing toggle in the bottom root slot in all-machines mode, even without server cards", () => {
    const row = {
      ...okAccount("claude-code", [win("Weekly limit", 30)], "Max", "worker-claude"),
      accountKey: "anthropic:account:no-server-card",
      observedAt: 1000,
    };
    const machines = [
      machine("server", [], "connected", { server: true, displayName: "Server" }),
      machine("worker", [row], "connected", { displayName: "Worker" }),
    ];

    const out = renderPopover({ machines, selectedTab: "claude-code" });
    const rootChildren = out.props.children.filter((n: any) => n && typeof n === "object");
    expect(rootChildren.filter((n: any) => n.type === "ClaudeKeyToggle")).toHaveLength(1);
    const tabPanel = rootChildren.find((n: any) => n.props?.role === "tabpanel");
    expect(tabPanel).toBeDefined();
    expect(findNodes(tabPanel, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);
  });

  it("places the same single bottom toggle when one worker machine is selected, and omits it on other providers", () => {
    const claudeRow = {
      ...okAccount("claude-code", [win("Weekly limit", 30)], "Max", "worker-claude"),
      accountKey: "anthropic:account:worker-selected",
      observedAt: 1000,
    };
    const codexRow = {
      ...okAccount("codex", [win("Weekly limit", 40)], "Team", "worker-codex"),
      accountKey: "openai:chatgpt:worker-selected",
      observedAt: 1000,
    };
    const machines = [
      machine("server", [], "connected", { server: true, displayName: "Server" }),
      machine("worker", [claudeRow], "connected", { displayName: "Worker" }),
    ];

    const single = renderPopover({ machines, selectedTab: "claude-code", machineSelection: "worker" });
    expect(single.props.children.filter((n: any) => n?.type === "ClaudeKeyToggle")).toHaveLength(1);
    const singlePanel = single.props.children.find((n: any) => n?.props?.role === "tabpanel");
    expect(findNodes(singlePanel, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);

    const codexMachines = [
      machine("server", [], "connected", { server: true, displayName: "Server" }),
      machine("worker", [codexRow], "connected", { displayName: "Worker" }),
    ];
    const codexOut = renderPopover({ machines: codexMachines, selectedTab: "codex" });
    expect(findNodes(codexOut, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);
  });

});

describe("PLUG-496 Devin (acp-devin) multi-machine, tab ordering and labels", () => {
  const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

  it("PLUG-496: acp-devin is treated as multi-machine in machinesNeedingStatusRows and MachineSectionAll", () => {
    const offlineRemote = machine("worker-offline", [], "disconnected", { server: false, updatedAtMs: null });
    const errorRemote = machine("worker-err", [], "connected", { server: false, error: "host unreachable" });
    const healthyServer = machine(
      "main",
      [{ ...okAccount("acp-devin", [win("Weekly limit", 12)], "Max", "main:acp-devin"), accountKey: "cognition:devin:org-1:usr-1", observedAt: 2000 }],
      "connected",
      { server: true },
    );
    const machines = [healthyServer, offlineRemote, errorRemote];
    const quotas = H.buildLogicalQuotas(machines, "acp-devin", false);

    // Unlike server-only agy / acp-argon, acp-devin keeps remote machines in status rows
    expect(H.machinesNeedingStatusRows(machines, quotas, "acp-devin").map((m: any) => m.id)).toEqual([
      "worker-offline",
      "worker-err",
    ]);
    expect(H.machinesNeedingStatusRows(machines, [], "agy")).toEqual([]);
    expect(H.machinesNeedingStatusRows(machines, [], "acp-argon")).toEqual([]);

    // MachineSectionAll renders status section for non-server machine on acp-devin
    const srcMachineProviderAccounts = extractFunctionSource(bundle, "machineProviderAccounts");
    const srcMachineSectionAll = extractFunctionSource(bundle, "MachineSectionAll");
    const { MachineSectionAll } = new Function(`
      const p = (type, props) => ({ type, props });
      const MachineStatusRow = (props) => ({ type: "MachineStatusRow", props });
      ${srcMachineProviderAccounts}
      ${srcMachineSectionAll}
      return { MachineSectionAll };
    `)();

    expect(MachineSectionAll({ machine: offlineRemote, providerId: "acp-devin", snapshot: {} })).not.toBeNull();
    expect(MachineSectionAll({ machine: errorRemote, providerId: "acp-devin", snapshot: {} })).not.toBeNull();
    expect(MachineSectionAll({ machine: offlineRemote, providerId: "agy", snapshot: {} })).toBeNull();
    expect(MachineSectionAll({ machine: offlineRemote, providerId: "acp-argon", snapshot: {} })).toBeNull();
  });

  it("PLUG-496: providerTabsFor orders acp-devin before acp-argon and formatWindowLabel translates normalized Devin windows", () => {
    const srcProviderTabsFor = extractFunctionSource(bundle, "providerTabsFor");
    const { providerTabsFor } = new Function(`${srcProviderTabsFor}; return { providerTabsFor };`)();

    const machines = [
      machine("main", [
        okAccount("acp-argon", [win("Gemini 5h", 10)], "Pro", "argon-1"),
        okAccount("acp-devin", [win("Weekly limit", 20)], "Max", "devin-1"),
        okAccount("agy", [win("Gemini 5h", 30)], "Pro", "agy-1"),
        okAccount("claude-code", [win("Weekly limit", 40)], "Max", "claude-1"),
        okAccount("codex", [win("Weekly limit", 50)], "Team", "codex-1"),
      ], "connected", { server: true }),
    ];

    expect(providerTabsFor(machines).map((t: any) => t.id)).toEqual([
      "codex",
      "claude-code",
      "agy",
      "acp-devin",
      "acp-argon",
    ]);

    expect(H.formatWindowLabel("Daily limit")).toBe("Дневной лимит");
    expect(H.formatWindowLabel("Weekly limit")).toBe("Недельный лимит");
    expect(H.formatWindowLabel("Weekly · Fable")).toBe("Неделя (Fable)");
    expect(H.formatWindowLabel("Billing cycle")).toBe("Лимит цикла");
    expect(H.formatWindowLabel("ACU limit")).toBe("Лимит ACU");
    expect(H.formatWindowLabel("Extra usage")).toBe("Доп. баланс (Extra usage)");
    expect(H.formatWindowLabel("Prompt credits")).toBe("Кредиты запросов");
    expect(H.formatWindowLabel("Flow credits")).toBe("Кредиты действий");
    expect(H.formatWindowLabel("Daily · SWE-2.1")).toBe("День (SWE-2.1)");
    expect(H.formatWindowLabel("Daily limit · SWE-2.1")).toBe("День (SWE-2.1)");
    expect(H.formatWindowLabel("Weekly · SWE-2.1")).toBe("Неделя (SWE-2.1)");
    expect(H.formatWindowLabel("Weekly limit · SWE-2.1")).toBe("Неделя (SWE-2.1)");
  });
});
