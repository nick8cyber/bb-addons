/**
 * orchestrator §64.5 (r34.96, PLUG-648, ADR-0109): local loopback egress guard
 * standing outside `pi` between `pi` and untrusted `public` HTTP gateways.
 *
 * Invariants:
 * - Listens strictly on `127.0.0.1` on the configured port (never auto-switches).
 * - Without a valid in-memory session token + matching extension version,
 *   admitted model/gateway, clean redacted payload, and non-literal key ref,
 *   ZERO bytes leave for any upstream gateway.
 * - Redirects from upstream are refused (`redirect: "manual"`).
 * - Resolved API keys live only in memory (<= 5 min) and are stripped from
 *   upstream error responses before forwarding.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, hostname as osHostname } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PROBE_PROMPT, isEmptyBalance, matchesPatterns } from "./quota-hold.js";
import {
  DEFAULT_PUBLIC_EGRESS_PORT,
  redactPublicText,
  scanPublicText,
} from "./public-egress.js";
import type { Policy } from "./policy.js";
import type { DlpRedactionEngine } from "./zero-leak-dlp.js";
import {
  destroySnapshotSandbox,
  runInSandbox,
  type SandboxHandle,
  type SandboxRunResult,
} from "./zero-leak-sandbox.js";

const execFileAsync = promisify(execFile);

export const EGRESS_EXTENSION_VERSION = "1";
export const EGRESS_HEADER_NAME = "x-bb-egress";
export const EGRESS_MAX_BODY_BYTES = 8 * 1024 * 1024;
export const EGRESS_MAX_EXEC_BODY_BYTES = 2 * 1024 * 1024;
export const EGRESS_MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
export const EGRESS_KEY_CACHE_TTL_MS = 5 * 60 * 1000;
export const EGRESS_KEY_CMD_TIMEOUT_MS = 10_000;
export const EGRESS_EXEC_DEFAULT_TIMEOUT_MS = 120_000;
export const EGRESS_EXEC_MAX_TIMEOUT_MS = 600_000;
export const EGRESS_PROBE_TIMEOUT_MS = 30_000;

export const ALLOWED_SANDBOX_TOOLS = [
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "find",
  "ls",
] as const;

export type SandboxToolName = (typeof ALLOWED_SANDBOX_TOOLS)[number];
const ALLOWED_TOOL_SET: ReadonlySet<string> = new Set(ALLOWED_SANDBOX_TOOLS);

/** §64.5 п.4: constant system prompt replacing ALL `system`/`developer` messages. */
export const PUBLIC_SYSTEM_PROMPT = [
  "You are a coding assistant executing inside an isolated sandbox.",
  "Your working directory is /workspace. Network access is disabled.",
  `Available tools: ${ALLOWED_SANDBOX_TOOLS.join(", ")}.`,
  "Apply the requested changes cleanly and provide a concise final summary in your last message.",
].join("\n");

const REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasOnlyKeys = (v: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(v).every((key) => allowed.includes(key));

/** §64.5 п.3: rebuild every optional field but `tools` from checked values.
 * An unknown top-level field is dropped; a known one with a wrong type,
 * value or combination refuses the whole request. Nothing is coerced.
 * `sentTools` — the canonical set this very request will carry. */
export function buildRequestParams(
  body: Readonly<Record<string, unknown>>,
  sentTools: ReadonlySet<string>,
): { ok: true; params: Record<string, unknown> } | { ok: false; field: string } {
  const params: Record<string, unknown> = {};
  const refuse = (field: string) => ({ ok: false as const, field });

  for (const field of ["stream", "parallel_tool_calls"] as const) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== "boolean") return refuse(field);
    params[field] = body[field];
  }
  if (body.stream_options !== undefined) {
    const raw = body.stream_options;
    if (
      body.stream !== true ||
      !isPlainObject(raw) ||
      !hasOnlyKeys(raw, ["include_usage"]) ||
      (raw.include_usage !== undefined && typeof raw.include_usage !== "boolean")
    ) {
      return refuse("stream_options");
    }
    params.stream_options = raw.include_usage === undefined ? {} : { include_usage: raw.include_usage };
  }
  for (const field of ["max_tokens", "max_completion_tokens"] as const) {
    const raw = body[field];
    if (raw === undefined) continue;
    if (!Number.isSafeInteger(raw) || (raw as number) <= 0) return refuse(field);
    params[field] = raw;
  }
  if (body.temperature !== undefined) {
    const raw = body.temperature;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 2) return refuse("temperature");
    params.temperature = raw;
  }
  if (body.reasoning_effort !== undefined) {
    const raw = body.reasoning_effort;
    if (typeof raw !== "string" || !REASONING_EFFORTS.has(raw)) return refuse("reasoning_effort");
    params.reasoning_effort = raw;
  }
  if (body.tool_choice !== undefined) {
    const raw = body.tool_choice;
    if (raw === "auto" || raw === "none" || raw === "required") {
      params.tool_choice = raw;
    } else {
      const fn = isPlainObject(raw) ? raw.function : undefined;
      if (
        !isPlainObject(raw) ||
        !hasOnlyKeys(raw, ["type", "function"]) ||
        raw.type !== "function" ||
        !isPlainObject(fn) ||
        !hasOnlyKeys(fn, ["name"]) ||
        typeof fn.name !== "string" ||
        !ALLOWED_TOOL_SET.has(fn.name) ||
        !sentTools.has(fn.name)
      ) {
        return refuse("tool_choice");
      }
      params.tool_choice = { type: "function", function: { name: fn.name } };
    }
  }
  return { ok: true, params };
}

/** §64.5 п.5: plugin-owned canonical tool schemas replacing whatever `pi` sent. */
export const CANONICAL_SANDBOX_TOOLS: Readonly<Record<SandboxToolName, Record<string, unknown>>> = {
  read: {
    type: "function",
    function: {
      name: "read",
      description: "Read the contents of a file inside /workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file to read" },
          offset: { type: "number", description: "1-indexed line offset" },
          limit: { type: "number", description: "Maximum number of lines to read" },
        },
        required: ["path"],
      },
    },
  },
  write: {
    type: "function",
    function: {
      name: "write",
      description: "Create or overwrite a file inside /workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file to write" },
          content: { type: "string", description: "Full file contents" },
        },
        required: ["path", "content"],
      },
    },
  },
  edit: {
    type: "function",
    function: {
      name: "edit",
      description: "Replace exact text inside an existing file in /workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the file to edit" },
          oldText: { type: "string", description: "Exact text to find" },
          newText: { type: "string", description: "Replacement text" },
        },
        required: ["path", "oldText", "newText"],
      },
    },
  },
  bash: {
    type: "function",
    function: {
      name: "bash",
      description: "Execute a shell command inside the isolated /workspace sandbox.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
          timeout: { type: "number", description: "Optional timeout in seconds" },
        },
        required: ["command"],
      },
    },
  },
  grep: {
    type: "function",
    function: {
      name: "grep",
      description: "Search file contents inside /workspace.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Pattern to search for" },
          path: { type: "string", description: "Optional directory or file path" },
          glob: { type: "string", description: "Optional filename glob filter" },
          ignoreCase: { type: "boolean" },
          literal: { type: "boolean" },
          limit: { type: "number" },
        },
        required: ["pattern"],
      },
    },
  },
  find: {
    type: "function",
    function: {
      name: "find",
      description: "Find files by glob pattern inside /workspace.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern to match" },
          path: { type: "string", description: "Optional root directory" },
          limit: { type: "number" },
        },
        required: ["pattern"],
      },
    },
  },
  ls: {
    type: "function",
    function: {
      name: "ls",
      description: "List directory entries inside /workspace.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Optional directory path" },
          limit: { type: "number" },
        },
      },
    },
  },
};

/** §64.5 п.7: build the upstream chat completions URL without adding `/v1`. */
export function buildUpstreamChatUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) throw new Error("empty gateway baseUrl");
  return `${trimmed}/chat/completions`;
}

const ENV_REF_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

export type KeyResolutionResult =
  | { ok: true; token: string; baseUrl: string }
  | { ok: false; code: "gateway-key-literal" | "gateway-not-found" | "gateway-key-unreadable"; message: string };

/** Strip the resolved API key (and URL-encoded variant) from upstream error text. */
export function stripKeyFromError(text: string, key: string): string {
  if (!text || !key) return text;
  let out = text.split(key).join("[key-redacted]");
  const encoded = encodeURIComponent(key);
  if (encoded !== key) out = out.split(encoded).join("[key-redacted]");
  return out;
}

function defaultModelsJsonPath(): string {
  return process.env.PI_GATEWAYS_MODELS_JSON || path.join(homedir(), ".pi", "agent", "models.json");
}

function truncateExecOutput(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  const marker = "\n[output truncated at 1 MiB]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, "utf8"));
  return {
    text: `${buf.subarray(0, budget).toString("utf8")}${marker}`,
    truncated: true,
  };
}

export interface GuardSessionInput {
  gatewayId: string;
  modelId: string;
  dlp: DlpRedactionEngine;
  sandbox?: Pick<SandboxHandle, "sandboxDir" | "emptyMaskPath" | "confidentialMounts">;
  knownSecrets?: readonly string[];
  extraScanner?: (text: string) => readonly string[];
  onContentDenied?: (info: { reason: string; categories: Record<string, number> }) => void | Promise<void>;
}

export interface GuardSessionRegistration {
  token: string;
  headerValue: string;
  guardUrl: string;
}

export type DirectProbeResult =
  | { kind: "ok" }
  | { kind: "quota"; text: string; at: number; status?: number }
  | { kind: "other"; why: string };

export interface EgressGuardOptions {
  /** Listening port on `127.0.0.1` (default 18791). */
  port?: number;
  /** Path to `models.json` (defaults to `PI_GATEWAYS_MODELS_JSON` or `~/.pi/agent/models.json`). */
  modelsJsonPath?: string | (() => string);
  /** Timeout for `!command` key readers in ms (default 10 000 ms). */
  keyCommandTimeoutMs?: number;
  /** Override fetch implementation (tests). */
  fetchImpl?: typeof fetch;
  /** Override `runInSandbox` implementation (tests). */
  runInSandboxImpl?: (
    handle: Pick<SandboxHandle, "sandboxDir" | "emptyMaskPath" | "confidentialMounts">,
    command: readonly string[],
    opts?: { timeoutMs?: number; input?: string; trust?: "public"; dlp?: DlpRedactionEngine },
  ) => Promise<SandboxRunResult>;
  /** Override env for `$VAR` key resolution (tests). */
  env?: Record<string, string | undefined>;
  /** Clock function (tests). */
  now?: () => number;
  /** Timeout for direct guarded balance probe (default 15s, §64.8 п.5). */
  probeTimeoutMs?: number;
  /** Hostname for residual scanning (tests). */
  hostname?: string;
  /** Enabled gateway ids (for status reporting). */
  gateways?: () => readonly string[];
  /** Optional logger (never logs keys, tokens, or raw findings). */
  log?: { info?(m: string): void; warn?(m: string): void };
}

interface ActiveSession {
  token: string;
  tokenBuf: Buffer;
  gatewayId: string;
  modelId: string;
  dlp: DlpRedactionEngine;
  sandbox?: Pick<SandboxHandle, "sandboxDir" | "emptyMaskPath" | "confidentialMounts">;
  knownSecrets?: readonly string[];
  extraScanner?: (text: string) => readonly string[];
  verifiedCache: Map<string, string>;
  denied: boolean;
  /** §64.5 п.10: one controller per request being forwarded. */
  inflight: Set<AbortController>;
  onContentDenied?: (info: { reason: string; categories: Record<string, number> }) => void | Promise<void>;
}

interface CachedKey {
  keyRef: string;
  baseUrl: string;
  token: string;
  expiresAt: number;
}

export interface EgressGuard {
  start(port?: number): Promise<{ ok: true; port: number } | { ok: false; reason: "port-busy" | "error" }>;
  stop(): Promise<void>;
  getStatus(): { status: "stopped" | "listening" | "port-busy"; port: number | null; gateways: string[] };
  registerSession(input: GuardSessionInput): GuardSessionRegistration;
  revokeSession(token: string): void;
  hasActiveSession(token: string): boolean;
  checkGatewayReady(gatewayId: string): Promise<{ ok: true; baseUrl: string } | { ok: false; code: string; message: string }>;
  probeGateway(gatewayId: string, modelId: string, quotaPatterns?: readonly string[]): Promise<DirectProbeResult>;
  clearKeyCache(): void;
  /** Model requests being forwarded right now, over all sessions. */
  activeRequestCount(): number;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  opts: { close?: boolean } = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload, "utf8")),
    "cache-control": "no-store",
    ...(opts.close ? { connection: "close" } : {}),
  });
  res.end(payload);
}

function sendDenied(res: ServerResponse, reason: string, opts: { close?: boolean } = {}): void {
  sendJson(
    res,
    403,
    {
      error: {
        code: "public-egress-denied",
        message: `public-egress-denied: ${reason}`,
      },
    },
    opts,
  );
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Resolve `task` unless `signal` fires first; a late outcome of `task` is
 * swallowed, so an abandoned key reader never becomes an unhandled rejection. */
async function orAborted<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([task, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort!);
    task.catch(() => undefined);
  }
}

/** The client's body broke off (400), as opposed to our own failure (500). */
class RequestBodyBrokenError extends Error {}

async function readBodyLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      total += buf.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
      } else {
        chunks.push(buf);
      }
    }
  } catch {
    throw new RequestBodyBrokenError();
  }
  if (!req.complete) throw new RequestBodyBrokenError();
  return exceeded ? null : Buffer.concat(chunks);
}

/** Default bundled path to `pi-extension/bb-egress.ts`. */
export function bundledPiExtensionPath(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(dir, "..", "pi-extension", "bb-egress.ts");
}

/** Default pi extensions directory (`~/.pi/agent/extensions`). */
export function defaultPiExtensionsDir(): string {
  return process.env.BB_PI_EXTENSIONS_DIR || path.join(homedir(), ".pi", "agent", "extensions");
}

export interface EnsurePiExtensionResult {
  ok: boolean;
  targetPath: string;
  sha256?: string;
  overwritten?: boolean;
  error?: string;
}

/** §64.6: ensure `bb-egress.ts` is installed in pi's extensions directory with
 * the exact SHA-256 of the bundled source. If tampered/mismatched, overwrites
 * atomically; if overwrite fails (e.g. read-only / permission denied), returns
 * `{ ok: false }` so gate row 7 refuses with `sandbox-unavailable` (T19). */
export async function ensurePiEgressExtension(opts: {
  sourcePath?: string;
  extensionsDir?: string;
} = {}): Promise<EnsurePiExtensionResult> {
  const sourcePath = opts.sourcePath ?? bundledPiExtensionPath();
  const extensionsDir = opts.extensionsDir ?? defaultPiExtensionsDir();
  const targetPath = path.join(extensionsDir, "bb-egress.ts");
  try {
    const sourceBuf = await readFile(sourcePath);
    const expectedSha = createHash("sha256").update(sourceBuf).digest("hex");
    let existingSha: string | null = null;
    try {
      const existingBuf = await readFile(targetPath);
      existingSha = createHash("sha256").update(existingBuf).digest("hex");
    } catch {
      existingSha = null;
    }
    if (existingSha === expectedSha) {
      return { ok: true, targetPath, sha256: expectedSha, overwritten: false };
    }
    await mkdir(extensionsDir, { recursive: true });
    const tmpPath = `${targetPath}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      await writeFile(tmpPath, sourceBuf, { mode: 0o644 });
      await rename(tmpPath, targetPath);
    } catch (writeErr) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      return {
        ok: false,
        targetPath,
        error: writeErr instanceof Error ? writeErr.message : String(writeErr),
      };
    }
    const verified = createHash("sha256").update(await readFile(targetPath)).digest("hex");
    if (verified !== expectedSha) {
      return { ok: false, targetPath, error: "post-write SHA-256 mismatch" };
    }
    return { ok: true, targetPath, sha256: expectedSha, overwritten: true };
  } catch (err) {
    return {
      ok: false,
      targetPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** §64.6 п.1: write `<sandboxDir>.launch.json` with mode `0600` strictly
 * outside `sandboxDir` (O_NOFOLLOW | O_EXCL). */
export async function writePublicLaunchFile(
  sandboxDir: string,
  config: { guardUrl: string; token: string; version?: string },
): Promise<string> {
  const cleaned = path.resolve(sandboxDir).replace(/[\\/]+$/, "");
  const filePath = `${cleaned}.launch.json`;
  const payload = `${JSON.stringify({
    guardUrl: config.guardUrl,
    token: config.token,
    version: config.version ?? EGRESS_EXTENSION_VERSION,
  })}\n`;
  await rm(filePath, { force: true }).catch(() => undefined);
  const handle = await open(
    filePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(payload, "utf8");
    await chmod(filePath, 0o600);
  } finally {
    await handle.close();
  }
  return filePath;
}

/** §64.5: create the local loopback egress guard HTTP server. */
export function createEgressGuard(opts: EgressGuardOptions = {}): EgressGuard {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const nowFn = opts.now ?? Date.now;
  const keyCmdTimeout = opts.keyCommandTimeoutMs ?? EGRESS_KEY_CMD_TIMEOUT_MS;
  const runSandbox = opts.runInSandboxImpl ?? runInSandbox;
  const host = opts.hostname ?? osHostname();

  let server: http.Server | null = null;
  let status: "stopped" | "listening" | "port-busy" = "stopped";
  let listeningPort: number | null = null;
  const sessions = new Map<string, ActiveSession>();
  let forwarding = 0;
  const keyCache = new Map<string, CachedKey>();

  const modelsPath = (): string =>
    typeof opts.modelsJsonPath === "function"
      ? opts.modelsJsonPath()
      : opts.modelsJsonPath ?? defaultModelsJsonPath();

  const resolveGatewayKey = async (gatewayId: string): Promise<KeyResolutionResult> => {
    let parsed: { providers?: Record<string, unknown> };
    try {
      const raw = await readFile(modelsPath(), "utf8");
      parsed = JSON.parse(raw) as { providers?: Record<string, unknown> };
    } catch {
      return { ok: false, code: "gateway-not-found", message: "models.json is unreadable" };
    }
    const block = parsed?.providers?.[gatewayId] as Record<string, unknown> | undefined;
    if (!block || typeof block !== "object" || typeof block.baseUrl !== "string" || !block.baseUrl.trim()) {
      return { ok: false, code: "gateway-not-found", message: `gateway ${gatewayId} not found in models.json` };
    }
    const baseUrl = block.baseUrl.trim();
    const keyRef = typeof block.apiKey === "string" ? block.apiKey : "";
    if (!keyRef) {
      return { ok: false, code: "gateway-key-unreadable", message: `gateway ${gatewayId} has no apiKey` };
    }
    const isCmd = keyRef.startsWith("!");
    const isEnv = !isCmd && ENV_REF_RE.test(keyRef);
    if (!isCmd && !isEnv) {
      return {
        ok: false,
        code: "gateway-key-literal",
        message: "gateway-key-literal: apiKey in models.json must be a !command or $ENV reference, never a literal",
      };
    }

    const cached = keyCache.get(gatewayId);
    if (cached && cached.keyRef === keyRef && cached.baseUrl === baseUrl && cached.expiresAt > nowFn()) {
      return { ok: true, token: cached.token, baseUrl };
    }

    let token = "";
    if (isEnv) {
      const varName = keyRef.startsWith("${") ? keyRef.slice(2, -1) : keyRef.slice(1);
      const envMap = opts.env ?? process.env;
      token = (envMap[varName] ?? "").trim();
      if (!token) {
        return { ok: false, code: "gateway-key-unreadable", message: `environment variable ${varName} is unset` };
      }
    } else {
      const cmd = keyRef.slice(1);
      try {
        const { stdout } = await execFileAsync("/bin/sh", ["-c", cmd], {
          encoding: "utf8",
          timeout: keyCmdTimeout,
          killSignal: "SIGKILL",
          maxBuffer: 64 * 1024,
        });
        token = stdout.trim();
      } catch {
        return { ok: false, code: "gateway-key-unreadable", message: "gateway key reader failed or timed out" };
      }
      if (!token) {
        return { ok: false, code: "gateway-key-unreadable", message: "gateway key reader returned empty output" };
      }
    }

    keyCache.set(gatewayId, {
      keyRef,
      baseUrl,
      token,
      expiresAt: nowFn() + EGRESS_KEY_CACHE_TTL_MS,
    });
    return { ok: true, token, baseUrl };
  };

  /** §64.5 п.10: end the admission and every request running under it. */
  const closeSession = (session: ActiveSession): void => {
    sessions.delete(session.token);
    for (const controller of session.inflight) controller.abort();
  };

  const isAdmitted = (session: ActiveSession): boolean =>
    !session.denied && sessions.get(session.token) === session;

  const authenticate = (req: IncomingMessage): ActiveSession | null => {
    const raw = req.headers[EGRESS_HEADER_NAME];
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (typeof header !== "string") return null;
    const sep = header.indexOf(":");
    if (sep <= 0) return null;
    const version = header.slice(0, sep);
    const token = header.slice(sep + 1);
    if (version !== EGRESS_EXTENSION_VERSION || !token) return null;
    const suppliedBuf = Buffer.from(token, "utf8");
    for (const session of sessions.values()) {
      if (session.denied) continue;
      if (
        session.tokenBuf.length === suppliedBuf.length &&
        timingSafeEqual(session.tokenBuf, suppliedBuf)
      ) {
        return session;
      }
    }
    return null;
  };

  const sanitizeStringForSession = (
    session: ActiveSession,
    raw: string,
  ): { ok: true; value: string } | { ok: false; categories: Record<string, number> } => {
    const digest = createHash("sha256").update(raw, "utf8").digest("hex");
    const cached = session.verifiedCache.get(digest);
    if (cached !== undefined) return { ok: true, value: cached };

    const { redacted } = redactPublicText(raw, session.dlp);
    const scan = scanPublicText(redacted, {
      file: "egress-request.txt",
      hostname: host,
      knownSecrets: session.knownSecrets,
      extraScanner: session.extraScanner,
    });
    if (!scan.clean) {
      return { ok: false, categories: scan.categories };
    }
    session.verifiedCache.set(digest, redacted);
    return { ok: true, value: redacted };
  };

  const sanitizeMessages = (
    session: ActiveSession,
    rawMessages: unknown,
  ):
    | { ok: true; messages: Record<string, unknown>[] }
    | { ok: false; reason: "invalid-messages" | "non-text-part" | "residual-finding"; categories?: Record<string, number> } => {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      return { ok: false, reason: "invalid-messages" };
    }
    const out: Record<string, unknown>[] = [
      { role: "system", content: PUBLIC_SYSTEM_PROMPT },
    ];
    for (const item of rawMessages) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, reason: "invalid-messages" };
      }
      const msg = item as Record<string, unknown>;
      const role = typeof msg.role === "string" ? msg.role : "";
      // §64.5 п.4: drop ALL system and developer messages everywhere.
      if (role === "system" || role === "developer") continue;
      if (role !== "user" && role !== "assistant" && role !== "tool") {
        return { ok: false, reason: "invalid-messages" };
      }

      const cleanMsg: Record<string, unknown> = { role };
      if (typeof msg.tool_call_id === "string") {
        const s = sanitizeStringForSession(session, msg.tool_call_id);
        if (!s.ok) return { ok: false, reason: "residual-finding", categories: s.categories };
        cleanMsg.tool_call_id = s.value;
      }
      if (typeof msg.name === "string" && ALLOWED_TOOL_SET.has(msg.name)) {
        cleanMsg.name = msg.name;
      }

      // Content: string, null/undefined (assistant tool_calls), or array of strictly text parts.
      if (typeof msg.content === "string") {
        const s = sanitizeStringForSession(session, msg.content);
        if (!s.ok) return { ok: false, reason: "residual-finding", categories: s.categories };
        cleanMsg.content = s.value;
      } else if (Array.isArray(msg.content)) {
        const cleanParts: Record<string, unknown>[] = [];
        for (const part of msg.content) {
          if (!part || typeof part !== "object" || Array.isArray(part)) {
            return { ok: false, reason: "non-text-part" };
          }
          const p = part as Record<string, unknown>;
          if (p.type !== "text" || typeof p.text !== "string") {
            return { ok: false, reason: "non-text-part" };
          }
          const s = sanitizeStringForSession(session, p.text);
          if (!s.ok) return { ok: false, reason: "residual-finding", categories: s.categories };
          cleanParts.push({ type: "text", text: s.value });
        }
        cleanMsg.content = cleanParts;
      } else if (msg.content === null || msg.content === undefined) {
        if (msg.content === null) cleanMsg.content = null;
      } else {
        return { ok: false, reason: "non-text-part" };
      }

      // Assistant tool_calls arguments.
      if (Array.isArray(msg.tool_calls)) {
        const cleanCalls: Record<string, unknown>[] = [];
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
          const call = tc as Record<string, unknown>;
          const fn = call.function as Record<string, unknown> | undefined;
          if (!fn || typeof fn !== "object" || typeof fn.name !== "string") continue;
          if (!ALLOWED_TOOL_SET.has(fn.name)) continue;
          const rawArgs = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          const sArgs = sanitizeStringForSession(session, rawArgs);
          if (!sArgs.ok) return { ok: false, reason: "residual-finding", categories: sArgs.categories };
          const idRaw = typeof call.id === "string" ? call.id : "";
          const sId = idRaw ? sanitizeStringForSession(session, idRaw) : { ok: true as const, value: "" };
          if (!sId.ok) return { ok: false, reason: "residual-finding", categories: sId.categories };
          cleanCalls.push({
            ...(sId.value ? { id: sId.value } : {}),
            type: "function",
            function: {
              name: fn.name,
              arguments: sArgs.value,
            },
          });
        }
        if (cleanCalls.length > 0) cleanMsg.tool_calls = cleanCalls;
      }

      out.push(cleanMsg);
    }
    // §64.5 п.3: only the plugin's own system message is left — nothing to ask.
    if (out.length === 1) return { ok: false, reason: "invalid-messages" };
    return { ok: true, messages: out };
  };

  /** `null` — not an array of objects (§64.5 п.3). */
  const sanitizeTools = (rawTools: unknown): Record<string, unknown>[] | null => {
    if (rawTools === undefined) return [];
    if (!Array.isArray(rawTools) || !rawTools.every(isPlainObject)) return null;
    const seen = new Set<SandboxToolName>();
    const out: Record<string, unknown>[] = [];
    for (const t of rawTools) {
      const fn = t.function as Record<string, unknown> | undefined;
      const name = typeof fn?.name === "string" ? fn.name : typeof t.name === "string" ? t.name : "";
      if (!ALLOWED_TOOL_SET.has(name)) continue;
      const toolName = name as SandboxToolName;
      if (seen.has(toolName)) continue;
      seen.add(toolName);
      out.push(CANONICAL_SANDBOX_TOOLS[toolName]);
    }
    return out;
  };

  const handleChatCompletions = async (
    req: IncomingMessage,
    res: ServerResponse,
    gatewayId: string,
  ): Promise<void> => {
    const session = authenticate(req);
    if (!session) {
      sendDenied(res, "missing or invalid egress session token");
      return;
    }
    if (session.gatewayId !== gatewayId) {
      sendDenied(res, "gateway mismatch");
      return;
    }
    // §64.5 п.10: tie the forwarding to the admission and to this client
    // before the first wait. `res` closes early only when the connection is
    // gone; the end of the request body does not touch it.
    const controller = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) controller.abort();
    };
    session.inflight.add(controller);
    forwarding += 1;
    res.once("close", onClose);
    try {
      await forwardChat(req, res, session, gatewayId, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      // §64.5 п.11: the connection broke inside the body — a failed request,
      // whichever of the two noticed it first.
      if (res.destroyed && !req.complete) throw new RequestBodyBrokenError();
      // The client is gone, or the admission was withdrawn while it waited.
      if (res.headersSent) res.destroy();
      else if (!res.destroyed) sendDenied(res, "egress session is closed", { close: true });
    } finally {
      res.off("close", onClose);
      session.inflight.delete(controller);
      forwarding -= 1;
    }
  };

  const forwardChat = async (
    req: IncomingMessage,
    res: ServerResponse,
    session: ActiveSession,
    gatewayId: string,
    signal: AbortSignal,
  ): Promise<void> => {
    const rawBody = await orAborted(readBodyLimited(req, EGRESS_MAX_BODY_BYTES), signal);
    if (rawBody === null) {
      sendDenied(res, "request body exceeds 8 MiB limit", { close: true });
      return;
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendDenied(res, "request body must be a JSON object");
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendDenied(res, "invalid JSON body");
      return;
    }

    // §64.5 п.2: exact model match.
    if (body.model !== session.modelId) {
      sendDenied(res, "model mismatch");
      return;
    }

    // §64.5 п.4 + п.6: strip system/developer, redact and re-scan every string.
    const msgs = sanitizeMessages(session, body.messages);
    if (!msgs.ok) {
      if (msgs.reason === "residual-finding") {
        session.denied = true;
        // The refusal answers this very request, so its own controller stays.
        for (const other of session.inflight) if (other.signal !== signal) other.abort();
        sessions.delete(session.token);
        // §64.5 п.8: the callback marks the delegation before its first await;
        // the answer waits neither for the stop of the thread nor for a failure.
        void (async () => session.onContentDenied?.({
          reason: "residual-finding",
          categories: msgs.categories ?? {},
        }))().catch(() => opts.log?.warn?.("orchestrator: public-egress content-denied callback failed"));
      }
      sendDenied(res, msgs.reason);
      return;
    }

    // §64.5 п.3 + п.5: a new body from checked fields and canonical tools only.
    const tools = sanitizeTools(body.tools);
    if (!tools) {
      sendDenied(res, "invalid request field: tools");
      return;
    }
    const checked = buildRequestParams(
      body,
      new Set(tools.map((tool) => (tool.function as { name: string }).name)),
    );
    if (!checked.ok) {
      sendDenied(res, `invalid request field: ${checked.field}`);
      return;
    }
    const outbound: Record<string, unknown> = {
      model: session.modelId,
      messages: msgs.messages,
      ...(tools.length > 0 ? { tools } : {}),
      ...checked.params,
    };

    // §64.5 п.7: resolve key & upstream URL.
    const keyRes = await orAborted(resolveGatewayKey(gatewayId), signal);
    if (!keyRes.ok) {
      sendDenied(res, keyRes.code);
      return;
    }
    let upstreamUrl: string;
    try {
      upstreamUrl = buildUpstreamChatUrl(keyRes.baseUrl);
    } catch {
      sendDenied(res, "invalid upstream baseUrl");
      return;
    }

    // §64.5 п.10: the last look at the admission before anything leaves.
    signal.throwIfAborted();
    if (!isAdmitted(session)) {
      sendDenied(res, "egress session is closed");
      return;
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetchFn(upstreamUrl, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          authorization: `Bearer ${keyRes.token}`,
          "content-type": "application/json",
          "user-agent": "bb-egress-client/1.0",
          accept: outbound.stream === true ? "text/event-stream, application/json" : "application/json",
        },
        body: JSON.stringify(outbound),
      });
    } catch {
      signal.throwIfAborted();
      sendJson(res, 502, {
        error: { code: "upstream-unreachable", message: "upstream gateway request failed" },
      });
      return;
    }

    // §64.5 п.7: redirects are strictly forbidden.
    if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
      try {
        await upstreamRes.body?.cancel();
      } catch {
        /* ignore */
      }
      sendDenied(res, "upstream redirect refused");
      return;
    }

    // §64.5 п.9: error responses keep status & text with API key stripped.
    if (!upstreamRes.ok) {
      let errText = "";
      try {
        errText = await upstreamRes.text();
      } catch {
        signal.throwIfAborted();
        errText = `HTTP ${upstreamRes.status}`;
      }
      const sanitizedErr = stripKeyFromError(errText, keyRes.token);
      res.writeHead(upstreamRes.status, {
        "content-type": isJsonText(sanitizedErr) ? "application/json" : "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(sanitizedErr, "utf8")),
        "cache-control": "no-store",
      });
      res.end(sanitizedErr);
      return;
    }

    // Stream 2xx response directly without modification. §64.5 п.9: of the
    // gateway's headers only the kind of the body is told, in our own words.
    const isStream = /^text\/event-stream\s*(?:;|$)/i.test(upstreamRes.headers.get("content-type")?.trim() ?? "");
    const headers: Record<string, string> = {
      "content-type": isStream ? "text/event-stream" : "application/json",
      "cache-control": "no-store",
    };
    res.writeHead(upstreamRes.status, headers);
    if (!upstreamRes.body) {
      res.end();
      return;
    }
    // A failed read (the gateway broke off, or the request was aborted) is
    // passed on as a broken stream, never as a normally finished answer.
    try {
      await pipeline(Readable.fromWeb(upstreamRes.body as WebReadableStream), res, { signal });
    } catch {
      res.destroy();
    }
  };

  const handleExec = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const session = authenticate(req);
    if (!session) {
      sendDenied(res, "missing or invalid egress session token");
      return;
    }
    if (!session.sandbox) {
      sendDenied(res, "sandbox is not attached to session");
      return;
    }
    const rawBody = await readBodyLimited(req, EGRESS_MAX_EXEC_BODY_BYTES);
    if (rawBody === null) {
      sendDenied(res, "exec request too large", { close: true });
      return;
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        sendDenied(res, "exec body must be an object");
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      sendDenied(res, "invalid exec JSON");
      return;
    }

    let argv: string[];
    if (typeof body.command === "string" && body.command.length > 0) {
      argv = ["/bin/sh", "-c", body.command];
    } else if (
      Array.isArray(body.command) &&
      body.command.length > 0 &&
      body.command.every((c): c is string => typeof c === "string")
    ) {
      argv = body.command;
    } else {
      sendDenied(res, "exec command is required");
      return;
    }

    const input = typeof body.input === "string" ? body.input : undefined;
    const rawTimeout = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
      ? Math.trunc(body.timeoutMs)
      : EGRESS_EXEC_DEFAULT_TIMEOUT_MS;
    const timeoutMs = Math.max(100, Math.min(EGRESS_EXEC_MAX_TIMEOUT_MS, rawTimeout));

    // The round may have ended while the body was on its way.
    if (!isAdmitted(session)) {
      sendDenied(res, "egress session is closed");
      return;
    }
    const result = await runSandbox(session.sandbox, argv, {
      timeoutMs,
      ...(input !== undefined ? { input } : {}),
      trust: "public",
      dlp: session.dlp,
    });
    const out = truncateExecOutput(result.stdout, EGRESS_MAX_EXEC_OUTPUT_BYTES);
    const err = truncateExecOutput(result.stderr, EGRESS_MAX_EXEC_OUTPUT_BYTES);
    sendJson(res, 200, {
      exitCode: result.exitCode,
      signal: result.signal,
      stdout: out.text,
      stderr: err.text,
      timedOut: result.timedOut,
      truncated: out.truncated || err.truncated,
    });
  };

  /** §64.5 п.11: one failed request ends here, whatever its handler left open. */
  const guarded = (res: ServerResponse, work: Promise<void>): void => {
    work.catch((error: unknown) => {
      const broken = error instanceof RequestBodyBrokenError;
      opts.log?.warn?.(
        `orchestrator: public-egress request failed: ${broken ? "request-body-broken" : "internal-error"}`,
      );
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(
        res,
        broken ? 400 : 500,
        {
          error: broken
            ? { code: "invalid-request-body", message: "request body was not received completely" }
            : { code: "internal-error", message: "egress guard failed to process the request" },
        },
        { close: true },
      );
    }).catch(() => {
      res.destroy();
    });
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    // A socket error outside a pending read or write must not reach the process.
    req.on("error", () => undefined);
    res.on("error", () => undefined);
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    if (method === "POST" && urlPath === "/exec") {
      guarded(res, handleExec(req, res));
      return;
    }
    const gwMatch = /^\/gw\/([A-Za-z0-9][A-Za-z0-9._-]{0,62})\/v1\/chat\/completions$/.exec(urlPath);
    if (method === "POST" && gwMatch) {
      guarded(res, handleChatCompletions(req, res, gwMatch[1]!));
      return;
    }
    sendDenied(res, "endpoint not allowed");
  };

  return {
    start: async (port?: number) => {
      if (server && status === "listening" && listeningPort !== null) {
        return { ok: true, port: listeningPort };
      }
      const targetPort = port ?? opts.port ?? DEFAULT_PUBLIC_EGRESS_PORT;
      return await new Promise((resolve) => {
        const srv = http.createServer(onRequest);
        srv.once("error", (err: NodeJS.ErrnoException) => {
          server = null;
          listeningPort = null;
          if (err.code === "EADDRINUSE") {
            status = "port-busy";
            resolve({ ok: false, reason: "port-busy" });
          } else {
            status = "stopped";
            resolve({ ok: false, reason: "error" });
          }
        });
        srv.listen(targetPort, "127.0.0.1", () => {
          server = srv;
          status = "listening";
          const addr = srv.address();
          listeningPort = typeof addr === "object" && addr ? addr.port : targetPort;
          resolve({ ok: true, port: listeningPort });
        });
      });
    },

    stop: async () => {
      for (const session of [...sessions.values()]) closeSession(session);
      keyCache.clear();
      const srv = server;
      server = null;
      status = "stopped";
      listeningPort = null;
      if (!srv) return;
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
        srv.closeAllConnections?.();
      });
    },

    getStatus: () => ({
      status,
      port: listeningPort,
      gateways: opts.gateways ? [...opts.gateways()] : [],
    }),

    registerSession: (input) => {
      const token = randomBytes(32).toString("hex");
      const active: ActiveSession = {
        token,
        tokenBuf: Buffer.from(token, "utf8"),
        gatewayId: input.gatewayId,
        modelId: input.modelId,
        dlp: input.dlp,
        sandbox: input.sandbox,
        knownSecrets: input.knownSecrets,
        extraScanner: input.extraScanner,
        verifiedCache: new Map(),
        denied: false,
        inflight: new Set(),
        onContentDenied: input.onContentDenied,
      };
      sessions.set(token, active);
      const port = listeningPort ?? opts.port ?? DEFAULT_PUBLIC_EGRESS_PORT;
      return {
        token,
        headerValue: `${EGRESS_EXTENSION_VERSION}:${token}`,
        guardUrl: `http://127.0.0.1:${port}`,
      };
    },

    revokeSession: (token) => {
      const session = sessions.get(token);
      if (session) closeSession(session);
    },

    hasActiveSession: (token) => {
      const s = sessions.get(token);
      return Boolean(s && !s.denied);
    },

    checkGatewayReady: async (gatewayId) => {
      const res = await resolveGatewayKey(gatewayId);
      if (!res.ok) return { ok: false, code: res.code, message: res.message };
      return { ok: true, baseUrl: res.baseUrl };
    },

    probeGateway: async (gatewayId, modelId, quotaPatterns = []) => {
      const keyRes = await resolveGatewayKey(gatewayId);
      if (!keyRes.ok) {
        return { kind: "other", why: keyRes.code };
      }
      let url: string;
      try {
        url = buildUpstreamChatUrl(keyRes.baseUrl);
      } catch {
        return { kind: "other", why: "invalid baseUrl" };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), opts.probeTimeoutMs ?? EGRESS_PROBE_TIMEOUT_MS);
      timer.unref?.();
      try {
        const response = await fetchFn(url, {
          method: "POST",
          redirect: "manual",
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${keyRes.token}`,
            "content-type": "application/json",
            "user-agent": "bb-egress-client/1.0",
          },
          body: JSON.stringify({
            model: modelId,
            messages: [{ role: "user", content: PROBE_PROMPT }],
            max_tokens: 1,
          }),
        });
        if (response.status >= 200 && response.status < 300) {
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          return { kind: "ok" };
        }
        if (response.status >= 300 && response.status < 400) {
          try {
            await response.body?.cancel();
          } catch {
            /* ignore */
          }
          return { kind: "other", why: `upstream redirect HTTP ${response.status}` };
        }
        const rawText = await response.text().catch(() => `HTTP ${response.status}`);
        const text = stripKeyFromError(rawText, keyRes.token);
        if (
          response.status === 402 ||
          response.status === 429 ||
          isEmptyBalance(text, response.status) ||
          matchesPatterns(text, quotaPatterns)
        ) {
          return { kind: "quota", text, at: nowFn(), status: response.status };
        }
        return { kind: "other", why: `HTTP ${response.status}: ${text.slice(0, 200)}` };
      } catch (e) {
        return {
          kind: "other",
          why: e instanceof Error ? e.message : String(e),
        };
      } finally {
        clearTimeout(timer);
      }
    },

    clearKeyCache: () => {
      keyCache.clear();
    },

    activeRequestCount: () => forwarding,
  };
}

// ── Runtime Coordinator for Guarded Public Rounds (§64.5–§64.7) ────

export interface ActivePublicRound {
  delegationId: number;
  taskKey: string;
  round: number;
  route: string;
  gatewayId: string;
  modelId: string;
  repoRoot: string;
  baseSha: string;
  dlp: DlpRedactionEngine;
  sandbox: SandboxHandle;
  launchFilePath: string;
  token: string;
  confidentialPaths: string[];
}

export interface PublicEgressRuntime {
  readonly guard: EgressGuard;
  readonly activeRounds: Map<number, ActivePublicRound>;
  /** §64.3 п.3: this server's address for the DLP lists, when known. */
  serverUrl?(): string | undefined;
  syncPolicy(policy: Policy | null | undefined): Promise<void>;
  checkRouteReady(gatewayId: string): Promise<{ ok: boolean; reason?: string }>;
  cleanupOrphanedSnapshots(baseDir?: string): Promise<number>;
  stop(): Promise<void>;
}

/** §64.5 п.1, §64.7 п.3: the round is over, whatever its outcome — revoke the
 * token first, then drop the snapshot and the launch file. Idempotent. */
export async function cleanupActivePublicRound(
  runtime: Pick<PublicEgressRuntime, "guard" | "activeRounds"> | null | undefined,
  delegationId: number,
): Promise<boolean> {
  const round = runtime?.activeRounds.get(delegationId);
  if (!runtime || !round) return false;
  runtime.guard.revokeSession(round.token);
  runtime.activeRounds.delete(delegationId);
  // The launch file goes last: the orphan sweep finds leftovers by it.
  await destroySnapshotSandbox(round.sandbox).catch(() => undefined);
  await rm(round.launchFilePath, { force: true }).catch(() => undefined);
  return true;
}

/** Clean up `/tmp/bb-sandbox-*` directories (and companion `.launch.json`/`.git-ref`/etc.)
 * that do not belong to any live guarded round (§64.7 п.5). */
export async function cleanupOrphanedPublicSnapshots(
  activeSandboxDirs: ReadonlySet<string>,
  baseDir = "/tmp",
  /** `/tmp` is shared with other BB servers and test runs: only snapshots
   * launched through this guard port are ours to remove. */
  guardPort?: number,
): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await readdir(baseDir);
  } catch {
    return 0;
  }
  const launchFiles = entries.filter((name) => name.startsWith("bb-sandbox-") && name.endsWith(".launch.json"));
  for (const lf of launchFiles) {
    const baseName = lf.slice(0, -".launch.json".length);
    const fullDir = path.join(baseDir, baseName);
    if (activeSandboxDirs.has(fullDir)) continue;
    if (guardPort !== undefined) {
      const launch = await readFile(path.join(baseDir, lf), "utf8")
        .then((raw) => JSON.parse(raw) as { guardUrl?: unknown })
        .catch(() => null);
      if (launch?.guardUrl !== `http://127.0.0.1:${guardPort}`) continue;
    }
    for (const suffix of ["", ".launch.json", ".git-ref", ".empty", ".patch.diff", ".manifest.json"]) {
      await rm(path.join(baseDir, `${baseName}${suffix}`), { recursive: true, force: true }).catch(() => undefined);
    }
    removed += 1;
  }
  return removed;
}

export function createPublicEgressRuntime(opts: {
  modelsJsonPath?: string | (() => string);
  extensionsDir?: string;
  extensionSourcePath?: string;
  serverUrl?: () => string | undefined;
  log?: { info?(m: string): void; warn?(m: string): void };
} = {}): PublicEgressRuntime {
  let configuredGateways: string[] = [];
  let configuredPort: number | null = null;
  const activeRounds = new Map<number, ActivePublicRound>();

  const guard = createEgressGuard({
    modelsJsonPath: opts.modelsJsonPath,
    gateways: () => configuredGateways,
    log: opts.log,
  });

  // The plugin syncs the policy more than once while it starts. Overlapping
  // starts would meet their own listener as `port-busy`, so they run in turn,
  // each against the latest configuration.
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;
  const inOrder = (step: () => Promise<void>): Promise<void> => {
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run;
  };
  const applyListener = async (): Promise<void> => {
    const port = stopped ? null : configuredPort;
    const st = guard.getStatus();
    if (st.status === "listening") {
      if (st.port === port) return;
      await guard.stop();
    }
    if (port === null) return;
    const started = await guard.start(port);
    if (!started.ok) {
      opts.log?.warn?.(`orchestrator: public-egress guard failed to bind 127.0.0.1:${port} (${started.reason})`);
    } else {
      opts.log?.info?.(`orchestrator: public-egress guard listening on 127.0.0.1:${started.port}`);
    }
  };

  return {
    guard,
    activeRounds,
    ...(opts.serverUrl ? { serverUrl: opts.serverUrl } : {}),

    syncPolicy: (policy) => {
      const pe = policy?.publicEgress;
      configuredGateways = [...(pe?.gateways ?? [])];
      configuredPort = configuredGateways.length ? (pe?.port ?? DEFAULT_PUBLIC_EGRESS_PORT) : null;
      return inOrder(applyListener);
    },

    checkRouteReady: async (gatewayId) => {
      await queue; // a policy sync in flight decides whether the guard listens
      const st = guard.getStatus();
      if (st.status !== "listening") {
        return { ok: false, reason: st.status === "port-busy" ? "guard-port-busy" : "guard-not-listening" };
      }
      const ext = await ensurePiEgressExtension({
        sourcePath: opts.extensionSourcePath,
        extensionsDir: opts.extensionsDir,
      });
      if (!ext.ok) {
        return { ok: false, reason: `extension-unavailable: ${ext.error ?? "failed"}` };
      }
      const gw = await guard.checkGatewayReady(gatewayId);
      if (!gw.ok) {
        return { ok: false, reason: gw.code };
      }
      return { ok: true };
    },

    cleanupOrphanedSnapshots: async (baseDir) => {
      if (configuredPort === null) return 0;
      const liveDirs = new Set([...activeRounds.values()].map((r) => r.sandbox.sandboxDir));
      return await cleanupOrphanedPublicSnapshots(liveDirs, baseDir, configuredPort);
    },

    stop: () => {
      activeRounds.clear();
      configuredGateways = [];
      configuredPort = null;
      stopped = true;
      return inOrder(() => guard.stop());
    },
  };
}
