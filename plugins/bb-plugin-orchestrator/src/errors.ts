/**
 * Structured plugin error: a stable `code` for agents and scripts, a
 * human-readable `message`, and an optional `hint` pointing at the fix.
 * There is no PluginCliError in the SDK, so the CLI layer formats these
 * itself (spec §6).
 */
export class OrchestratorError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    hint?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OrchestratorError";
    this.code = code;
    this.hint = hint;
    this.details = details;
  }
}

export interface ErrorBody {
  code: string;
  message: string;
  hint?: string;
  /** Structured caller context (e.g. the threadId/envId of a failed
   * coordinator worktree create) — rides into the `--json` error body. */
  details?: Record<string, unknown>;
}

export function toErrorBody(error: unknown): ErrorBody {
  if (error instanceof OrchestratorError) {
    const body: ErrorBody = { code: error.code, message: error.message };
    if (error.hint) body.hint = error.hint;
    if (error.details) body.details = error.details;
    return body;
  }
  return {
    code: "internal-error",
    message: error instanceof Error ? error.message : String(error),
  };
}

/** The §6 error payload for `--json` output and agent tools. */
export function errorJson(error: unknown): { ok: false; error: ErrorBody } {
  return { ok: false, error: toErrorBody(error) };
}

/** Structural BB SDK error codes proving a thread does not exist (§46.1). */
export const THREAD_GONE_CODES = ["not_found", "thread_not_found"] as const;

const THREAD_GONE_CODE_SET: ReadonlySet<string> = new Set(THREAD_GONE_CODES);

/** Only a structured SDK verdict proves the thread is gone (§46.1). */
export function isThreadGoneError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && THREAD_GONE_CODE_SET.has(code);
}

/** Only confirmed thread deletion removes a coordinator role (§61.1). */
export function isThreadDeletedError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  return (e as { code?: unknown }).code === "thread_not_found";
}

/** §48.3 п.8 / §48.4 п.2 (r34.72, PLUG-595): self-reload gate and closed-DB barrier codes. */
export const PLUGIN_RELOADING_CODE = "plugin-reloading";
export const PLUGIN_DISPOSED_CODE = "plugin-disposed";

export function isPluginDisposedError(e: unknown): boolean {
  if (e instanceof OrchestratorError && e.code === PLUGIN_DISPOSED_CODE) {
    return true;
  }
  if (typeof e === "object" && e !== null) {
    return (e as { code?: unknown }).code === PLUGIN_DISPOSED_CODE;
  }
  return false;
}
