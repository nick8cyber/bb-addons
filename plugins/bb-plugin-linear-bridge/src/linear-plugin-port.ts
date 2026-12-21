import { z } from "zod";
import { bounded } from "./orchestrator-port.ts";
import type { Rpc, RunCli } from "./orchestrator-port.ts";

const response = z.object({ ok: z.boolean(), message: z.string().nullable() });
const config = z.object({ values: z.record(z.string(), z.unknown()) });

export class LinearPluginPort {
  readonly rpc: Rpc;
  readonly cli: RunCli;
  private readVersion: () => Promise<string | undefined>;
  constructor(rpc: Rpc, cli: RunCli, readVersion: () => Promise<string | undefined> = async () => undefined) {
    this.rpc = rpc;
    this.cli = cli;
    this.readVersion = readVersion;
  }

  async version() { return await this.readVersion().catch(() => undefined) ?? "unknown"; }

  async bind(threadId: string, issueId: string | null, identifier?: string | null) {
    const send = async (id: string | null) => response.parse(await bounded(this.rpc({
      pluginId: "linear", method: "bindThread", input: { threadId, issueId: id },
    }), 5000));
    try {
      let result = await send(issueId);
      if (!result.ok && identifier && /not.found|unknown|identifier/i.test(result.message ?? "")) {
        result = await send(identifier);
      }
      return result.ok ? "ok" : "failed:rejected";
    } catch { return "failed:unavailable"; }
  }

  async values() {
    try { return config.parse(await this.cli(["plugin", "config", "linear", "--json"])).values; }
    catch { return undefined; }
  }
}
