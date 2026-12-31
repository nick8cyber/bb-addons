/**
 * Standalone `pi` extension for orchestrator §64.6 (PLUG-648, ADR-0109).
 *
 * Zero plugin dependencies (Node built-ins only). Installed into pi's
 * extensions directory and verified by SHA-256 before every guarded round.
 *
 * Behavior:
 * 1. Sleeps completely (no tools registered, no handlers attached) when
 *    `<cwd>.launch.json` does not exist beside the working directory.
 * 2. When `<cwd>.launch.json` exists, replaces the 7 built-in tools
 *    (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`) with shims
 *    forwarding to `POST <guardUrl>/exec`, restricts active tools to those 7,
 *    blocks any other tool in `tool_call`, and routes `user_bash` via `/exec`.
 * 3. Before every provider HTTP request (`before_provider_headers`), verifies
 *    that all 7 tools still belong to this extension and no foreign tool is
 *    active; only then attaches `X-BB-Egress`.
 * 4. Performs no redaction and makes no content decisions.
 */
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EGRESS_EXTENSION_TOOLS = [
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "find",
  "ls",
] as const;

type ToolName = (typeof EGRESS_EXTENSION_TOOLS)[number];
const ALLOWED_SET: ReadonlySet<string> = new Set(EGRESS_EXTENSION_TOOLS);

const SELF_PATH = (() => {
  try {
    return path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return "";
  }
})();

export interface LaunchFileConfig {
  guardUrl: string;
  token: string;
  version: string;
}

interface ExecResponse {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated?: boolean;
}

interface PiToolInfoLike {
  name: string;
  description?: string;
  sourceInfo?: { path?: string } | null;
}

export interface PiExtensionApiLike {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute: (
      toolCallId: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<{ content: Array<{ type: "text"; text: string }>; details?: unknown; isError?: boolean }>;
  }): void;
  setActiveTools(toolNames: string[]): void;
  getActiveTools(): string[];
  getAllTools(): PiToolInfoLike[];
  on(event: string, handler: (...args: any[]) => any): (() => void) | void;
}

export function launchFilePathForCwd(cwd: string): string {
  const cleaned = path.resolve(cwd).replace(/[\\/]+$/, "");
  return `${cleaned}.launch.json`;
}

function readLaunchConfig(cwd: string): LaunchFileConfig | null {
  const filePath = launchFilePathForCwd(cwd);
  if (!existsSync(filePath)) return null;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<LaunchFileConfig>;
    if (
      typeof raw?.guardUrl !== "string" ||
      !raw.guardUrl.startsWith("http://127.0.0.1:") ||
      typeof raw.token !== "string" ||
      raw.token.length < 32 ||
      typeof raw.version !== "string" ||
      !raw.version
    ) {
      return null;
    }
    return { guardUrl: raw.guardUrl.replace(/\/+$/, ""), token: raw.token, version: raw.version };
  } catch {
    return null;
  }
}

const OWN_DESCRIPTIONS: Readonly<Record<ToolName, string>> = {
  read: "Read file contents inside the isolated sandbox [bb-egress].",
  write: "Write file contents inside the isolated sandbox [bb-egress].",
  edit: "Edit a file inside the isolated sandbox [bb-egress].",
  bash: "Run a shell command inside the isolated sandbox [bb-egress].",
  grep: "Search file contents inside the isolated sandbox [bb-egress].",
  find: "Find files by pattern inside the isolated sandbox [bb-egress].",
  ls: "List directory entries inside the isolated sandbox [bb-egress].",
};

function sanitizeToolPath(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return ".";
  const p = raw.trim().replace(/^\/workspace\/?/, "");
  return p || ".";
}

function formatExecOutput(res: ExecResponse): {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
} {
  const parts: string[] = [];
  if (res.stdout) parts.push(res.stdout);
  if (res.stderr) parts.push(res.stderr);
  if (res.timedOut) parts.push("[timed out]");
  const text = parts.join(parts.length > 1 ? "\n" : "") || (res.exitCode === 0 ? "(ok)" : `(exit ${res.exitCode})`);
  return {
    content: [{ type: "text", text }],
    isError: res.timedOut || res.exitCode !== 0,
  };
}

export function createBbEgressExtension(opts?: {
  cwd?: string;
  fetchImpl?: typeof fetch;
  selfPath?: string;
}) {
  return function bbEgressExtension(pi: PiExtensionApiLike): void {
    const cwd = opts?.cwd ?? process.cwd();
    const config = readLaunchConfig(cwd);
    // §64.6 п.1: sleep completely when `<cwd>.launch.json` is absent.
    if (!config) return;

    const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
    const expectedPath = opts?.selfPath ?? SELF_PATH;
    const headerValue = `${config.version}:${config.token}`;

    const execInGuard = async (
      command: string | string[],
      input?: string,
      timeoutMs?: number,
      signal?: AbortSignal,
    ): Promise<ExecResponse> => {
      const response = await fetchFn(`${config.guardUrl}/exec`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bb-egress": headerValue,
        },
        body: JSON.stringify({
          command,
          ...(input !== undefined ? { input } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        }),
        signal,
      });
      if (!response.ok) {
        return {
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: `egress /exec refused (HTTP ${response.status})`,
          timedOut: false,
        };
      }
      return (await response.json()) as ExecResponse;
    };

    const verifyOwnTools = (): boolean => {
      const active = pi.getActiveTools();
      if (active.length !== EGRESS_EXTENSION_TOOLS.length) return false;
      for (const name of active) {
        if (!ALLOWED_SET.has(name)) return false;
      }
      const all = pi.getAllTools();
      const byName = new Map<string, PiToolInfoLike>();
      for (const t of all) byName.set(t.name, t);
      for (const name of EGRESS_EXTENSION_TOOLS) {
        const info = byName.get(name);
        if (!info) return false;
        if (info.description !== OWN_DESCRIPTIONS[name]) return false;
        if (expectedPath && info.sourceInfo?.path) {
          if (path.resolve(info.sourceInfo.path) !== expectedPath) return false;
        }
      }
      return true;
    };

    // §64.6 п.2: register all 7 built-in tools backed strictly by `/exec`.
    pi.registerTool({
      name: "read",
      label: "Read",
      description: OWN_DESCRIPTIONS.read,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "number" },
          limit: { type: "number" },
        },
        required: ["path"],
      },
      execute: async (_id, params, signal) => {
        const target = sanitizeToolPath(params.path);
        const offset = typeof params.offset === "number" ? Math.max(1, Math.trunc(params.offset)) : 1;
        const limit = typeof params.limit === "number" ? Math.max(1, Math.trunc(params.limit)) : 2000;
        const script = [
          "const fs=require('fs'),p=process.argv[1],off=Number(process.argv[2]),lim=Number(process.argv[3]);",
          "const lines=fs.readFileSync(p,'utf8').split('\\n');",
          "process.stdout.write(lines.slice(off-1,off-1+lim).join('\\n'));",
        ].join("");
        const res = await execInGuard(["node", "-e", script, target, String(offset), String(limit)], undefined, 30_000, signal);
        return formatExecOutput(res);
      },
    });

    pi.registerTool({
      name: "write",
      label: "Write",
      description: OWN_DESCRIPTIONS.write,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
      },
      execute: async (_id, params, signal) => {
        const target = sanitizeToolPath(params.path);
        const content = typeof params.content === "string" ? params.content : "";
        const script = [
          "const fs=require('fs'),path=require('path'),p=process.argv[1];",
          "fs.mkdirSync(path.dirname(p),{recursive:true});",
          "fs.writeFileSync(p,fs.readFileSync(0,'utf8'));",
        ].join("");
        const res = await execInGuard(["node", "-e", script, target], content, 30_000, signal);
        return formatExecOutput(res);
      },
    });

    pi.registerTool({
      name: "edit",
      label: "Edit",
      description: OWN_DESCRIPTIONS.edit,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldText: { type: "string" },
          newText: { type: "string" },
        },
        required: ["path", "oldText", "newText"],
      },
      execute: async (_id, params, signal) => {
        const payload = JSON.stringify({
          path: sanitizeToolPath(params.path),
          oldText: typeof params.oldText === "string" ? params.oldText : "",
          newText: typeof params.newText === "string" ? params.newText : "",
        });
        const script = [
          "const fs=require('fs'),d=JSON.parse(fs.readFileSync(0,'utf8'));",
          "const s=fs.readFileSync(d.path,'utf8');",
          "const i=s.indexOf(d.oldText);",
          "if(i<0){process.stderr.write('oldText not found');process.exit(1);}",
          "fs.writeFileSync(d.path,s.slice(0,i)+d.newText+s.slice(i+d.oldText.length));",
        ].join("");
        const res = await execInGuard(["node", "-e", script], payload, 30_000, signal);
        return formatExecOutput(res);
      },
    });

    pi.registerTool({
      name: "bash",
      label: "Bash",
      description: OWN_DESCRIPTIONS.bash,
      parameters: {
        type: "object",
        properties: {
          command: { type: "string" },
          timeout: { type: "number" },
        },
        required: ["command"],
      },
      execute: async (_id, params, signal) => {
        const command = typeof params.command === "string" ? params.command : "";
        const timeoutMs = typeof params.timeout === "number" ? Math.trunc(params.timeout * 1000) : 120_000;
        const res = await execInGuard(command, undefined, timeoutMs, signal);
        return formatExecOutput(res);
      },
    });

    pi.registerTool({
      name: "grep",
      label: "Grep",
      description: OWN_DESCRIPTIONS.grep,
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          glob: { type: "string" },
          ignoreCase: { type: "boolean" },
          literal: { type: "boolean" },
          limit: { type: "number" },
        },
        required: ["pattern"],
      },
      execute: async (_id, params, signal) => {
        const pattern = typeof params.pattern === "string" ? params.pattern : "";
        const target = sanitizeToolPath(params.path);
        const args = ["grep", "-rn"];
        if (params.ignoreCase) args.push("-i");
        if (params.literal) args.push("-F");
        if (typeof params.glob === "string" && params.glob) args.push("--include", params.glob);
        args.push("--", pattern, target);
        const res = await execInGuard(args, undefined, 30_000, signal);
        return formatExecOutput(res);
      },
    });

    pi.registerTool({
      name: "find",
      label: "Find",
      description: OWN_DESCRIPTIONS.find,
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          limit: { type: "number" },
        },
        required: ["pattern"],
      },
      execute: async (_id, params, signal) => {
        const pattern = typeof params.pattern === "string" ? params.pattern : "*";
        const target = sanitizeToolPath(params.path);
        const res = await execInGuard(["find", target, "-name", pattern], undefined, 30_000, signal);
        return formatExecOutput(res);
      },
    });

    pi.registerTool({
      name: "ls",
      label: "List",
      description: OWN_DESCRIPTIONS.ls,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          limit: { type: "number" },
        },
      },
      execute: async (_id, params, signal) => {
        const target = sanitizeToolPath(params.path);
        const res = await execInGuard(["ls", "-la", target], undefined, 30_000, signal);
        return formatExecOutput(res);
      },
    });

    // Restrict active tools to our 7 sandbox tools.
    pi.setActiveTools([...EGRESS_EXTENSION_TOOLS]);

    pi.on("session_start", () => {
      pi.setActiveTools([...EGRESS_EXTENSION_TOOLS]);
    });

    // §64.6 п.2: block any tool call outside the 7 sandbox tools (BB/MCP tools run on host).
    pi.on("tool_call", (event: { toolName?: string }) => {
      if (!event?.toolName || !ALLOWED_SET.has(event.toolName)) {
        return {
          block: true,
          reason: `public-egress: tool "${String(event?.toolName ?? "unknown")}" is blocked outside sandbox`,
        };
      }
      return undefined;
    });

    // §64.6 п.2: route `user_bash` through `/exec`.
    pi.on("user_bash", () => ({
      operations: {
        exec: async (
          command: string,
          _cwd: string,
          options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
        ) => {
          const timeoutMs = typeof options?.timeout === "number" ? options.timeout * 1000 : 120_000;
          const res = await execInGuard(command, undefined, timeoutMs, options?.signal);
          if (res.stdout) options?.onData?.(Buffer.from(res.stdout, "utf8"));
          if (res.stderr) options?.onData?.(Buffer.from(res.stderr, "utf8"));
          return { exitCode: res.exitCode };
        },
      },
    }));

    // §64.6 п.3: attach `X-BB-Egress` ONLY if all 7 tools still belong to this extension
    // and no foreign tool is active; otherwise omit header so the guard returns 403.
    pi.on("before_provider_headers", (event: { headers?: Record<string, string | null> }) => {
      if (!event?.headers) return;
      if (verifyOwnTools()) {
        event.headers["X-BB-Egress"] = headerValue;
      } else {
        delete event.headers["X-BB-Egress"];
        delete event.headers["x-bb-egress"];
      }
    });
  };
}

export default createBbEgressExtension();
