import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const defaultExecFileAsync = promisify(nodeExecFile);

export const MEMORY_KINDS = [
  "fact",
  "preference",
  "decision",
  "procedure",
  "episode",
  "reference",
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];
export type MemoryScope = "global" | "project";

export const memoryRecordSchema = z
  .object({
    id: z.string(),
    scope: z.enum(["global", "project"]),
    projectId: z.string().nullable(),
    name: z.string(),
    summary: z.string(),
    details: z.string(),
    kind: z.enum(MEMORY_KINDS),
    tags: z.array(z.string()),
    importance: z.number().int().min(0).max(100),
    pinned: z.boolean(),
    sourceThreadId: z.string().nullable(),
    writeReason: z.string(),
    version: z.number().int().min(1),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .strict();

export type MemoryRecord = z.infer<typeof memoryRecordSchema>;

export const listMemoriesOutputSchema = z
  .object({
    memories: z.array(memoryRecordSchema),
  })
  .strict();

export const updateMemoryOutputSchema = z
  .object({
    memory: memoryRecordSchema,
  })
  .strict();

export const deleteMemoryOutputSchema = z
  .object({
    deleted: z
      .object({
        id: z.string(),
        version: z.number().int(),
      })
      .strict(),
  })
  .strict();

export interface PluginsRpcLike {
  callRpc<TOutput>(args: {
    pluginId: string;
    method: string;
    input?: unknown;
    outputSchema?: z.ZodType<TOutput>;
  }): Promise<TOutput>;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface MemoryClientDeps {
  plugins: PluginsRpcLike;
  execFile?: ExecFileFn;
  baseEnv?: NodeJS.ProcessEnv;
}

export interface UpdateMemoryInput {
  id: string;
  expectedVersion: number;
  summary: string;
  details: string;
  kind: MemoryKind;
  tags: string[];
  importance: number;
  pinned: boolean;
}

export interface CreateMemoryInput {
  scope: MemoryScope;
  projectId: string | null;
  name: string;
  summary: string;
  details: string;
  kind: MemoryKind;
  tags: string[];
  importance: number;
  reason: string;
  pinned?: boolean;
}

export const MEMORY_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const MEMORY_SUMMARY_MAX = 400;
export const MEMORY_DETAILS_MAX = 16_000;
export const MEMORY_REASON_MAX = 500;
export const MEMORY_TAGS_MAX = 20;

export function validateMemoryLimits(fields: {
  name?: string;
  summary?: string;
  details?: string;
  reason?: string;
  tags?: readonly string[];
  importance?: number;
}): string | null {
  if (fields.name !== undefined && !MEMORY_NAME_RE.test(fields.name)) {
    return `invalid name: ${fields.name}`;
  }
  if (fields.summary !== undefined && (fields.summary.length === 0 || fields.summary.length > MEMORY_SUMMARY_MAX)) {
    return `summary length must be 1..${MEMORY_SUMMARY_MAX}`;
  }
  if (fields.details !== undefined && fields.details.length > MEMORY_DETAILS_MAX) {
    return `details length exceeds ${MEMORY_DETAILS_MAX}`;
  }
  if (fields.reason !== undefined && (fields.reason.length === 0 || fields.reason.length > MEMORY_REASON_MAX)) {
    return `reason length must be 1..${MEMORY_REASON_MAX}`;
  }
  if (fields.tags !== undefined) {
    if (fields.tags.length > MEMORY_TAGS_MAX) {
      return `tags count exceeds ${MEMORY_TAGS_MAX}`;
    }
    for (const tag of fields.tags) {
      if (tag.length === 0 || tag !== tag.toLowerCase() || tag.includes(",") || tag.trim() !== tag) {
        return `invalid tag: ${tag}`;
      }
    }
  }
  if (fields.importance !== undefined) {
    if (!Number.isInteger(fields.importance) || fields.importance < 0 || fields.importance > 100) {
      return `importance must be integer 0..100`;
    }
  }
  return null;
}

export function isVersionOrNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : "";
  const combined = `${code} ${msg}`.toLowerCase();
  return (
    combined.includes("version") ||
    combined.includes("conflict") ||
    combined.includes("stale") ||
    combined.includes("not found") ||
    combined.includes("not_found") ||
    combined.includes("missing") ||
    combined.includes("does not exist")
  );
}

export interface MemoryClient {
  listMemories(): Promise<MemoryRecord[]>;
  updateMemory(input: UpdateMemoryInput): Promise<MemoryRecord>;
  deleteMemory(id: string, expectedVersion: number): Promise<{ id: string; version: number }>;
  createMemory(input: CreateMemoryInput): Promise<MemoryRecord>;
}

export async function createMemory(
  input: CreateMemoryInput,
  deps: MemoryClientDeps,
): Promise<MemoryRecord> {
  const limitErr = validateMemoryLimits({
    name: input.name,
    summary: input.summary,
    details: input.details,
    reason: input.reason,
    tags: input.tags,
    importance: input.importance,
  });
  if (limitErr) {
    throw new Error(`memory-limits: ${limitErr}`);
  }
  if (input.scope === "project" && !input.projectId) {
    throw new Error("memory-limits: projectId required for project scope");
  }

  const args: string[] = [
    "memory",
    "add",
    "--scope",
    input.scope,
    "--name",
    input.name,
    "--summary",
    input.summary,
    "--details",
    input.details,
    "--reason",
    input.reason,
    "--kind",
    input.kind,
    ...(input.tags.length > 0 ? ["--tag", input.tags.join(",")] : []),
    "--importance",
    String(input.importance),
    ...(input.pinned ? ["--pinned"] : []),
    "--json",
  ];

  const env: NodeJS.ProcessEnv = { ...(deps.baseEnv ?? process.env) };
  if (input.scope === "project" && input.projectId) {
    env.BB_PROJECT_ID = input.projectId;
  } else {
    delete env.BB_PROJECT_ID;
  }

  const runExec: ExecFileFn =
    deps.execFile ??
    (async (file, execArgs, options) => {
      const res = await defaultExecFileAsync(file, [...execArgs], {
        env: options.env,
        timeout: options.timeout,
        encoding: "utf8",
      });
      return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    });

  await runExec("bb", args, { env, timeout: 60_000 });

  const listed = await deps.plugins.callRpc({
    pluginId: "memory",
    method: "listMemories",
    input: null,
    outputSchema: listMemoriesOutputSchema,
  });
  const parsed = listMemoriesOutputSchema.parse(listed);
  const targetProjectId = input.scope === "project" ? input.projectId : null;
  const matches = parsed.memories.filter(
    (m) => m.scope === input.scope && m.projectId === targetProjectId && m.name === input.name,
  );
  if (matches.length === 0) {
    throw new Error(`memory-create-not-found: ${input.scope}/${input.name}`);
  }
  matches.sort((a, b) => b.createdAt - a.createdAt);
  return matches[0];
}

export function createMemoryClient(deps: MemoryClientDeps): MemoryClient {
  return {
    async listMemories(): Promise<MemoryRecord[]> {
      const raw = await deps.plugins.callRpc({
        pluginId: "memory",
        method: "listMemories",
        input: null,
        outputSchema: listMemoriesOutputSchema,
      });
      return listMemoriesOutputSchema.parse(raw).memories;
    },

    async updateMemory(input: UpdateMemoryInput): Promise<MemoryRecord> {
      const raw = await deps.plugins.callRpc({
        pluginId: "memory",
        method: "updateMemory",
        input: {
          id: input.id,
          expectedVersion: input.expectedVersion,
          summary: input.summary,
          details: input.details,
          kind: input.kind,
          tags: input.tags,
          importance: input.importance,
          pinned: input.pinned,
        },
        outputSchema: updateMemoryOutputSchema,
      });
      return updateMemoryOutputSchema.parse(raw).memory;
    },

    async deleteMemory(id: string, expectedVersion: number): Promise<{ id: string; version: number }> {
      const raw = await deps.plugins.callRpc({
        pluginId: "memory",
        method: "deleteMemory",
        input: { id, expectedVersion },
        outputSchema: deleteMemoryOutputSchema,
      });
      return deleteMemoryOutputSchema.parse(raw).deleted;
    },

    async createMemory(input: CreateMemoryInput): Promise<MemoryRecord> {
      return createMemory(input, deps);
    },
  };
}
