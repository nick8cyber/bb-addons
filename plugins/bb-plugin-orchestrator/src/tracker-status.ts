import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { BbCli, BbCliResult } from "./bb-cli.js";
import type { TrackerStatusBatchFn, TrackerStatusFn } from "./shadow-reconcile.js";

const TRACKER_TASK_BY_KEY_OUTPUT = z.looseObject({
  task: z.looseObject({ status: z.string().min(1) }).nullable(),
});
const legacyCliOutput = z.object({ status: z.string().min(1) });
const cliMissing = z.object({
  ok: z.literal(false),
  error: z.object({ code: z.literal("task_not_found") }),
});

type LookupSource = "shadow" | "watchdog" | "single";
type LookupError = "rpc" | "timeout" | "invalid-response" | "cli" | "cli-unavailable";
type Deferral = "pass-keys" | "pass-deadline" | "outage" | "cli-budget";

export type TrackerLookup =
  | { kind: "found"; status: string }
  | { kind: "missing" }
  | { kind: "invalid-key" }
  | { kind: "error"; reason: LookupError }
  | { kind: "deferred"; reason: Deferral };

export interface TrackerStatusClient {
  lookupMany(keys: readonly string[], source: LookupSource): Promise<Map<string, TrackerLookup>>;
}

const defaults = {
  rpcTimeoutMs: 5_000,
  requestConcurrency: 4,
  passMaxKeys: 64,
  passDeadlineMs: 20_000,
  failureLimit: 3,
  outageCooldownMs: 60_000,
  cliTimeoutMs: 10_000,
  cliMaxPerWindow: 4,
  cliWindowMs: 60_000,
  attemptMemoryMax: 4_096,
};

type Plugins = Partial<Pick<NonNullable<BbPluginApi["sdk"]>["plugins"], "callRpc">>;
type RpcPlugins = Required<Plugins>;
type Transport = { rpc: RpcPlugins } | { cli: BbCli };

function hasCallRpc(plugins: Plugins | null | undefined): plugins is RpcPlugins {
  return typeof plugins?.callRpc === "function";
}

interface TrackerStatusDeps {
  plugins: () => Plugins | null | undefined;
  cli: BbCli | null;
  log?: { warn?(message: string): void };
  limits?: Partial<typeof defaults>;
  now?: () => number;
  schedule?: (callback: () => void, ms: number) => () => void;
  timeoutSignal?: (ms: number) => AbortSignal;
}

interface History {
  attempts: Map<string, number>;
  cursor: string;
}

interface Pass {
  deadline: number;
  starts: number;
  history?: History;
}

interface Request {
  key: string;
  pass: Pass;
  unrecorded: boolean;
  started: boolean;
  resolve(result: TrackerLookup): void;
}

function parseTrackerTaskKey(taskKey: string): string | null {
  const match = /^([A-Za-z][A-Za-z0-9]{0,9})-(\d+)$/.exec(taskKey.trim().toUpperCase());
  if (!match) return null;
  const num = Number(match[2]);
  if (!Number.isSafeInteger(num) || num < 1) return null;
  return `${match[1]}-${num}`;
}

function error(reason: LookupError): TrackerLookup {
  return { kind: "error", reason };
}

function statusResult(task: { status: string } | null): TrackerLookup {
  return task === null ? { kind: "missing" } : { kind: "found", status: task.status };
}

function parseCliStatus(result: BbCliResult): TrackerLookup {
  if (result.timedOut) return error("timeout");
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    return error(result.exitCode === 0 ? "invalid-response" : "cli");
  }
  if (result.exitCode !== 0) {
    return cliMissing.safeParse(value).success ? { kind: "missing" } : error("cli");
  }
  if (value && typeof value === "object" && "task" in value) {
    const parsed = TRACKER_TASK_BY_KEY_OUTPUT.safeParse(value);
    return parsed.success ? statusResult(parsed.data.task) : error("invalid-response");
  }
  const parsed = legacyCliOutput.safeParse(value);
  return parsed.success ? statusResult(parsed.data) : error("invalid-response");
}

async function lookupRpc(plugins: RpcPlugins, key: string, signal: AbortSignal) {
  try {
    const response = await plugins.callRpc({
      pluginId: "tasks",
      method: "getTaskByKey",
      input: { taskKey: key },
      outputSchema: TRACKER_TASK_BY_KEY_OUTPUT,
      signal,
    });
    if (signal.aborted) return error("timeout");
    // Also validate when the SDK bridge returns the response without parsing it.
    const parsed = TRACKER_TASK_BY_KEY_OUTPUT.safeParse(response);
    return parsed.success ? statusResult(parsed.data.task) : error("invalid-response");
  } catch (cause) {
    if (signal.aborted) return error("timeout");
    if (cause instanceof z.ZodError) return error("invalid-response");
    if (cause && typeof cause === "object" &&
        "status" in cause && cause.status === 404 &&
        "code" in cause && cause.code === "unknown_method") {
      return "unknown_method" as const;
    }
    return error("rpc");
  }
}

function schedule(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function orderKeys(keys: string[], history: History): string[] {
  const unknown: string[] = [];
  const known: { key: string; attempt: number }[] = [];
  for (const key of keys) {
    const attempt = history.attempts.get(key);
    if (attempt === undefined) unknown.push(key);
    else known.push({ key, attempt });
  }
  unknown.sort(compareKeys);
  const pivot = unknown.findIndex((key) => key > history.cursor);
  const rotated = pivot > 0 ? unknown.slice(pivot).concat(unknown.slice(0, pivot)) : unknown;
  known.sort((a, b) => a.attempt - b.attempt);
  return rotated.concat(known.map(({ key }) => key));
}

export function createTrackerStatusClient(deps: TrackerStatusDeps): TrackerStatusClient {
  const limits = { ...defaults, ...deps.limits };
  const now = deps.now ?? (() => performance.now());
  const setDeadline = deps.schedule ?? schedule;
  const timeoutSignal = deps.timeoutSignal ?? AbortSignal.timeout;
  const histories: Record<"shadow" | "watchdog", History> = {
    shadow: { attempts: new Map(), cursor: "" },
    watchdog: { attempts: new Map(), cursor: "" },
  };
  const waiting = new Set<Request>();
  const cliStarts: number[] = [];
  let active = 0;
  let cliActive = false;
  let cliOnly = false;
  let sequence = 0;
  let failures = 0;
  let generation = 0;
  let pauseUntil = -Infinity;

  function recordStart(request: Request) {
    if (request.started) return;
    request.started = true;
    request.pass.starts++;
    const history = request.pass.history;
    if (!history) return;
    if (request.unrecorded) history.cursor = request.key;
    // Insertion order is attempt order, including when a key is retried.
    history.attempts.delete(request.key);
    history.attempts.set(request.key, ++sequence);
    if (history.attempts.size > limits.attemptMemoryMax) {
      const oldest = history.attempts.keys().next();
      if (!oldest.done) history.attempts.delete(oldest.value);
    }
  }

  function recordResult(result: TrackerLookup, startedIn: number) {
    if (generation !== startedIn) return;
    if (result.kind === "found" || result.kind === "missing") failures = 0;
    if (result.kind !== "error" || ++failures < limits.failureLimit) return;
    failures = 0;
    generation++;
    pauseUntil = now() + limits.outageCooldownMs;
    deps.log?.warn?.(`orchestrator: Tasks status reads paused for ${limits.outageCooldownMs} ms`);
  }

  function finish(request: Request, result: TrackerLookup) {
    waiting.delete(request);
    request.resolve(result);
  }

  function deferral(request: Request, at: number): Deferral | undefined {
    if (at >= request.pass.deadline) return "pass-deadline";
    if (at < pauseUntil) return "outage";
    if (!request.started && request.pass.starts >= limits.passMaxKeys) return "pass-keys";
  }

  async function lookupCli(cli: BbCli, key: string): Promise<TrackerLookup> {
    try {
      return parseCliStatus(await cli.run(["tasks", "show", key, "--json"], {
        timeoutMs: limits.cliTimeoutMs,
      }));
    } catch {
      return error("cli");
    }
  }

  let pumping = false;
  let repump = false;

  async function run(request: Request, transport: Transport, at: number) {
    waiting.delete(request);
    recordStart(request);
    const startedIn = generation;
    active++;
    let result: TrackerLookup | "unknown_method" = error("rpc");
    try {
      if ("rpc" in transport) {
        let signal: AbortSignal | undefined;
        try {
          signal = timeoutSignal(limits.rpcTimeoutMs);
        } catch {
          // timeoutSignal failure stays error("rpc") while still releasing the slot.
        }
        if (signal) {
          result = await lookupRpc(transport.rpc, request.key, signal);
        }
      } else {
        cliActive = true;
        cliStarts.push(at);
        try {
          result = await lookupCli(transport.cli, request.key);
        } finally {
          cliActive = false;
        }
      }
    } finally {
      active--;
    }
    if (result === "unknown_method") {
      cliOnly = true;
      waiting.add(request);
    } else {
      recordResult(result, startedIn);
      request.resolve(result);
    }
    pump();
  }

  // Every admission and budget update happens synchronously before transport.
  // Busy CLI requests can wait while an eligible RPC takes a free slot.
  function pump() {
    if (pumping) {
      repump = true;
      return;
    }
    pumping = true;
    try {
      do {
        repump = false;
        for (const request of waiting) {
          const at = now();
          const reason = deferral(request, at);
          if (reason) {
            finish(request, { kind: "deferred", reason });
            continue;
          }
          if (active >= limits.requestConcurrency) continue;
          let rpcPlugins: RpcPlugins | null = null;
          try {
            const plugins = cliOnly ? undefined : deps.plugins();
            if (hasCallRpc(plugins)) rpcPlugins = plugins;
          } catch {
            const result = error("rpc");
            recordResult(result, generation);
            finish(request, result);
            continue;
          }
          if (rpcPlugins) {
            void run(request, { rpc: rpcPlugins }, at);
            continue;
          }
          while (cliStarts.length && at - cliStarts[0]! >= limits.cliWindowMs) cliStarts.shift();
          if (cliStarts.length >= limits.cliMaxPerWindow) {
            finish(request, { kind: "deferred", reason: "cli-budget" });
          } else if (!deps.cli) {
            const result = error("cli-unavailable");
            recordResult(result, generation);
            finish(request, result);
          } else if (!cliActive) {
            void run(request, { cli: deps.cli }, at);
          }
        }
      } while (repump);
    } finally {
      pumping = false;
    }
  }

  return {
    async lookupMany(taskKeys, source) {
      const startedAt = now();
      const result = new Map<string, TrackerLookup>();
      const aliases = new Map<string, string[]>();
      for (const input of new Set(taskKeys)) {
        const key = parseTrackerTaskKey(input);
        if (!key) {
          result.set(input, { kind: "invalid-key" });
          continue;
        }
        const inputs = aliases.get(key) ?? [];
        inputs.push(input);
        aliases.set(key, inputs);
      }
      if (!aliases.size) return result;

      const history = source === "single" ? undefined : histories[source];
      const keys = [...aliases.keys()];
      const pass: Pass = { deadline: startedAt + limits.passDeadlineMs, starts: 0, history };
      const pending = (history ? orderKeys(keys, history) : keys).map((key) =>
        new Promise<TrackerLookup>((resolve) => waiting.add({
          key, pass, unrecorded: !history?.attempts.has(key), started: false, resolve,
        })).then((outcome) => {
          for (const input of aliases.get(key)!) result.set(input, outcome);
        }),
      );
      let cancel: () => void;
      const armDeadline = () => {
        cancel = setDeadline(() => {
          if (now() >= pass.deadline) pump();
          else armDeadline();
        }, Math.max(0, Math.ceil(pass.deadline - now())));
      };
      armDeadline();
      try {
        pump();
        await Promise.all(pending);
      } finally {
        cancel!();
      }
      const counts = new Map<LookupError | Deferral, number>();
      const examples: string[] = [];
      for (const key of keys) {
        const outcome = result.get(aliases.get(key)![0]!)!;
        if (outcome.kind !== "error" && outcome.kind !== "deferred") continue;
        counts.set(outcome.reason, (counts.get(outcome.reason) ?? 0) + 1);
        if (examples.length < 5) examples.push(key);
      }
      if (counts.size) {
        const summary = [...counts].map(([reason, count]) => `${reason}=${count}`).join(", ");
        deps.log?.warn?.(`orchestrator: Tasks status ${source}: ${summary} (${examples.join(", ")})`);
      }
      return result;
    },
  };
}

export function trackerStatusFn(client: TrackerStatusClient): TrackerStatusFn {
  return async (key) => {
    const outcome = (await client.lookupMany([key], "single")).get(key)!;
    if (outcome.kind === "found") return outcome.status;
    if (outcome.kind === "error" || outcome.kind === "deferred") {
      throw new Error(`Tasks status ${key}: ${outcome.reason}`);
    }
    return null;
  };
}

export function trackerStatusBatchFn(client: TrackerStatusClient): TrackerStatusBatchFn {
  return async (keys) => {
    const statuses = new Map<string, string | null>();
    for (const [key, outcome] of await client.lookupMany(keys, "shadow")) {
      if (outcome.kind === "found") statuses.set(key, outcome.status);
      if (outcome.kind === "missing" || outcome.kind === "invalid-key") statuses.set(key, null);
    }
    return statuses;
  };
}
