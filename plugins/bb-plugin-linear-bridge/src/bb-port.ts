import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { bounded } from "./orchestrator-port.ts";
import type { Interaction, Turn } from "./rules.ts";

export interface Thread {
  id: string;
  projectId: string;
  parentThreadId: string | null;
  environmentId: string | null;
  title: string | null;
  titleFallback: string | null;
  status: string;
  archivedAt: number | null;
  deletedAt: number | null;
  createdAt: number;
  updatedAt: number;
}
export interface BbPort {
  get(id: string): Promise<Thread>;
  list(offset: number, limit: number): Promise<Thread[]>;
  firstBrief(id: string): Promise<string | null | undefined>;
  latestTurn(id: string): Promise<Turn | undefined>;
  interactions(id: string): Promise<Interaction[] | undefined>;
  output(id: string): Promise<string>;
  project(id: string): Promise<string>;
  environment(id: string): Promise<string>;
  send(id: string, text: string): Promise<"sent" | "queued" | "rejected" | "uncertain">;
}

type SdkInteraction = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["get"]>>;

export function interaction({ id, payload }: SdkInteraction): Interaction {
  const question = "questions" in payload ? payload.questions.map(item => item.prompt).join("\n")
    : "title" in payload ? payload.title : "";
  return { id, kind: payload.kind, question };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const signal = () => AbortSignal.timeout(15000);
export function sdkPort(sdk: BbPluginApi["sdk"]): BbPort {
  return {
    async get(threadId) { return await sdk.threads.get({ threadId, signal: signal() }); },
    async list(offset, limit) { return await sdk.threads.list({ archived: false, hasParent: false, includeHidden: true, offset, limit, signal: signal() }); },
    async firstBrief(threadId) {
      let afterSeq = 0;
      for (;;) {
        const page = await sdk.threads.events.list({ threadId, afterSeq: String(afterSeq),
          order: "asc", limit: "20", types: ["client/turn/requested"], signal: signal() });
        if (!page.length) return null;
        for (const row of page) {
          if (row.type !== "client/turn/requested" || row.seq <= afterSeq) throw new Error("journal-invalid");
          afterSeq = row.seq;
          if (row.data.initiator === "user") {
            return row.data.input.filter(part => part.type === "text").map(part => part.text).join("\n");
          }
        }
        if (page.length < 20) return null;
      }
    },
    async latestTurn(threadId) {
      const row = (await sdk.threads.events.list({ threadId, order: "desc", limit: "1",
        types: ["turn/completed"], signal: signal() }))[0];
      if (row?.type !== "turn/completed") return undefined;
      return { seq: row.seq, at: row.createdAt, success: row.data.status === "completed" && !row.data.error,
        error: row.data.error?.message };
    },
    async interactions(threadId) {
      const result: unknown = await sdk.threads.interactions.list({ threadId, signal: signal() });
      const rows = record(result)?.interactions ?? result;
      if (!Array.isArray(rows)) return undefined;
      const pending: Interaction[] = [];
      for (const input of rows) {
        const row = record(input);
        const payload = record(row?.payload) ?? row;
        const id = row?.id, kind = payload?.kind, status = row?.status ?? payload?.status;
        if (typeof id !== "string" || !id || typeof kind !== "string" || !kind) return undefined;
        if (status === "resolved" || status === "interrupted") continue;
        if (status !== undefined && status !== "pending" && status !== "resolving") return undefined;
        const question = Array.isArray(payload?.questions)
          ? payload.questions.map(item => record(item)?.prompt).filter(value => typeof value === "string").join("\n")
          : [payload?.title, payload?.question].find(value => typeof value === "string");
        pending.push({ id, kind, question: typeof question === "string" ? question : "" });
      }
      return pending.sort((a, b) => a.id.localeCompare(b.id));
    },
    async output(threadId) {
      const value = await sdk.threads.output({ threadId, signal: signal() });
      return value.output ?? "";
    },
    async project(projectId) { return (await sdk.projects.get({ projectId })).name; },
    async environment(environmentId) {
      const environment = await sdk.environments.get({ environmentId });
      const part = (text: string | null) => text && /^[\w./-]+$/.test(text) && !text.startsWith("/") ? text : "";
      const kind = environment.isWorktree ? "worktree" : environment.isGitRepo ? "checkout" : "окружение";
      const branch = part(environment.branchName), base = part(environment.baseBranch ?? environment.defaultBranch);
      return [kind, branch && `ветка \`${branch}\`${base ? ` (база \`${base}\`)` : ""}`].filter(Boolean).join(", ");
    },
    async send(threadId, text) {
      try {
        const result = await bounded(sdk.threads.send({ threadId, input: [{ type: "text", text, mentions: [] }],
          mode: "queue-if-active" }), 15000);
        if (result.ok && (result.delivery === "sent" || result.delivery === "queued")) return result.delivery;
        return "uncertain";
      } catch {
        return "uncertain";
      }
    },
  };
}
