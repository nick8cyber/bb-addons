import { execFile } from "node:child_process";
import { z } from "zod";

export type Rpc = (request: { pluginId: string; method: string; input: { threadId: string; issueId?: string | null } }) => Promise<unknown>;
export type RunCli = (args: string[]) => Promise<unknown>;
export const runCli: RunCli = args => new Promise((resolve, reject) => {
  execFile(process.env.BB_CLI || "bb", args, { timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, output) => {
    if (err) reject(new Error("cli-unavailable"));
    else {
      try { resolve(JSON.parse(output)); } catch { reject(new Error("cli-invalid-response")); }
    }
  });
});

export async function bounded<T>(promise: Promise<T>, ms: number) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("timeout")), ms);
    })]);
  } finally { clearTimeout(timeout); }
}

const roles = z.object({ role: z.string(), source: z.string().nullable(), base: z.string().optional() });
const entries = z.array(z.object({ status: z.string() }));
const status = z.object({ ok: z.literal(true), delegations: entries, helpers: entries, releases: entries });

export class OrchestratorPort {
  readonly rpc: Rpc;
  readonly cli: RunCli;
  readonly now: () => number;
  private cache = new Map<string, { expires: number; work: Promise<number | undefined> }>();
  private slots = [Promise.resolve(), Promise.resolve()];
  private slot = 0;

  constructor(rpc: Rpc, cli: RunCli, now: () => number) {
    this.rpc = rpc;
    this.cli = cli;
    this.now = now;
  }

  async threadRole(threadId: string) {
    try {
      return roles.parse(await bounded(this.rpc({ pluginId: "orchestrator", method: "threadRole", input: { threadId } }), 5000));
    } catch { return undefined; }
  }

  work(threadId?: string) {
    const key = threadId ?? "";
    const found = this.cache.get(key);
    if (found && found.expires > this.now()) return found.work;
    const slot = this.slot++ % this.slots.length;
    const work = this.slots[slot].then(async () => {
      try {
        const value = status.parse(await this.cli(["orchestrator", "status",
          ...(threadId ? ["--coordinator", threadId] : []), "--json"]));
        return [...value.delegations, ...value.helpers].filter(row => ["dispatching", "running"].includes(row.status)).length +
          value.releases.filter(row => ["auditing", "publishing"].includes(row.status)).length;
      } catch { return undefined; }
    });
    this.slots[slot] = work.then(() => {});
    this.cache.set(key, { work, expires: this.now() + 10000 });
    return work;
  }
}
