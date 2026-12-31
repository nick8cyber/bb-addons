/**
 * orchestrator §64.3–§64.4 (PLUG-648, ADR-0109): ONE assembly of the public
 * task packet and ONE set of guarded gate inputs for every admission point
 * (delegate, `--preset`, pre-spawn, busy-route advance, watchdog reissue,
 * run-queue). The same composition everywhere keeps the SHA-256 of an
 * unchanged task equal between the first assessment and the pre-spawn one.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { runChecked, runJson, type BbCli } from "./bb-cli.js";
import type { CmdRunner } from "./cmd.js";
import type { PublicEgressRuntime } from "./egress-guard.js";
import type { Policy, PolicyRoute } from "./policy.js";
import {
  assessPublicPacket,
  attachPublicEgress,
  classifyGuardedRoute,
  formatPublicEgressLog,
  isPublicEgressDenied,
  readAttachmentFile,
  withPublicEgress,
  type AssessPublicPacketResult,
  type GuardedRouteClassification,
  type PublicEgressAttach,
  type PublicPacketSpecSection,
  type RawPublicAttachment,
} from "./public-egress.js";
import { resolveTaskSpecContract, splitDocPaths } from "./spec-gate.js";
import type { DelegationRow, DelegationStore } from "./store.js";
import type { DlpRedactionOptions } from "./zero-leak-dlp.js";
import {
  attachDispatchInstructions,
  attachZeroLeakLaunch,
  parseDelegateAttach,
} from "./zero-leak-gate.js";
import { sandboxAdmission, type SandboxAdmission } from "./zero-leak-sandbox.js";
import type { CollectedTaskDiffs } from "./zero-leak-touch.js";

const TASK_SHOW_TIMEOUT_MS = 15_000;
const ATTACHMENT_TIMEOUT_MS = 30_000;
const ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** `bb tasks show --json` attachment: a DTO, normally without a local path. */
export interface PublicTaskAttachment {
  id?: string;
  fileName?: string;
  path?: string;
  mime?: string;
  mimeType?: string;
}

export interface PublicTaskCard {
  task?: { title?: string; description?: string };
  attachments?: PublicTaskAttachment[];
}

export interface PublicPacketDeps {
  store: DelegationStore;
  bbCli: BbCli;
  cmd?: CmdRunner;
  repoRoot?: string | null;
  serverUrl?: string;
  log?: { info?: (msg: string) => void };
}

export interface PublicPacketRequest {
  taskKey: string;
  /** The call's instructions as stored with the delegation (may already
   * carry `design_check_packet` as the trailing part). */
  instructions?: string | null;
  savedPaths?: readonly string[];
  diffs: Pick<CollectedTaskDiffs, "paths" | "unreadable">;
  confidentialPaths?: readonly string[];
  threadIds?: readonly (string | null | undefined)[];
  /** An already read card; absent — it is read here. */
  shown?: PublicTaskCard;
}

/** §34.6: the standardized `design_check` packet stored in the task payload. */
export function designCheckPacketOf(
  task: { node?: string | null; payload?: string | null } | null | undefined,
): string | undefined {
  if (task?.node !== "design_check" || !task.payload) return undefined;
  try {
    const packet = JSON.parse(task.payload)?.design_check_packet;
    return typeof packet === "string" && packet.trim() ? packet : undefined;
  } catch {
    return undefined;
  }
}

/** The body of the sections a contract names (`§64.3, 64.4` or a heading
 * text): the matching heading up to the next heading of the same level. */
export function extractSpecSections(markdown: string, wanted: string): { heading: string; content: string }[] {
  const names = wanted.split(/[,;\n]+/).map((s) => s.replace(/^\s*§\s*/, "").trim()).filter(Boolean);
  const lines = markdown.split("\n");
  const headings: { line: number; level: number; text: string }[] = [];
  let fence = "";
  lines.forEach((text, line) => {
    const mark = /^\s{0,3}(`{3,}|~{3,})/.exec(text)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence ? "" : mark;
      return;
    }
    const h = fence ? null : /^(#{1,6})\s+(.*)$/.exec(text);
    if (h) headings.push({ line, level: h[1]!.length, text: h[2]!.trim() });
  });
  const out: { heading: string; content: string }[] = [];
  for (const name of names) {
    const re = new RegExp(`^(?:§\\s*)?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\d|\\.\\d)`);
    const at = headings.findIndex((h) => re.test(h.text));
    if (at === -1) continue;
    const start = headings[at]!;
    const end = headings.slice(at + 1).find((h) => h.level <= start.level)?.line ?? lines.length;
    out.push({ heading: start.text, content: lines.slice(start.line + 1, end).join("\n").trim() });
  }
  return out;
}

/** §64.3 п.1: the spec sections the task's contract refers to, read from
 * the accepted revision. A contract without a section adds nothing: the
 * documents themselves are in the snapshot. `null` — a read failure. */
async function contractSpecSections(
  taskKey: string,
  deps: PublicPacketDeps,
): Promise<PublicPacketSpecSection[] | null> {
  const contract = resolveTaskSpecContract(taskKey, deps.store, null);
  const wanted = contract?.specSection?.trim();
  if (!contract || !wanted) return [];
  const files = splitDocPaths(contract.specPath);
  if (!files.length) return [];
  if (!deps.cmd || !deps.repoRoot) return null;
  const out: PublicPacketSpecSection[] = [];
  for (const file of files) {
    const res = await deps.cmd.run(
      "git",
      ["-C", deps.repoRoot, "show", `${contract.specSha?.trim() || "HEAD"}:${file}`],
      { cwd: deps.repoRoot, timeoutMs: ATTACHMENT_TIMEOUT_MS },
    );
    if (res.exitCode !== 0 || res.timedOut) return null;
    for (const section of extractSpecSections(res.stdout, wanted)) {
      out.push({ path: file, ...section });
    }
  }
  return out;
}

/** The regular way to read an attachment: `bb tasks attachment get`. */
async function downloadAttachment(bbCli: BbCli, id: string): Promise<Buffer> {
  const dir = await mkdtemp(path.join(tmpdir(), "bb-public-attachment-"));
  try {
    const out = path.join(dir, "content");
    await runChecked(bbCli, ["tasks", "attachment", "get", id, "--out", out, "--json"], {
      timeoutMs: ATTACHMENT_TIMEOUT_MS,
    });
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function rawAttachments(card: PublicTaskCard, bbCli: BbCli): RawPublicAttachment[] {
  return (card.attachments ?? []).map((a) => {
    const id = a.id && ATTACHMENT_ID_RE.test(a.id) ? a.id : undefined;
    const mimeType = a.mimeType ?? a.mime;
    return {
      name: a.fileName ?? a.path ?? "attachment",
      path: a.path ?? a.fileName,
      ...(mimeType ? { mimeType } : {}),
      // Neither a path nor an id: unreadable, hence `scan-failed` (§64.3 п.5).
      ...(a.path
        ? { read: () => readAttachmentFile(a.path!) }
        : id
          ? { read: () => downloadAttachment(bbCli, id) }
          : {}),
    };
  });
}

const unreadable = (name: string): RawPublicAttachment => ({
  name,
  read: () => {
    throw new Error("unreadable");
  },
});

/** §64.3 п.3: the stand's own lists for the DLP engine. */
function standDlpOptions(req: PublicPacketRequest, deps: PublicPacketDeps): DlpRedactionOptions {
  return {
    knownTaskKeys: [req.taskKey],
    knownThreadIds: [...new Set((req.threadIds ?? []).filter((id): id is string => Boolean(id)))],
    hostPaths: [...new Set([deps.repoRoot, homedir()])].filter(
      (p): p is string => typeof p === "string" && path.isAbsolute(p) && p.length > 1,
    ),
    ...(deps.serverUrl ? { serverUrl: deps.serverUrl } : {}),
  };
}

/** Assemble and assess the packet of one task (§64.3); writes the safe
 * journal line. Never throws: a source that cannot be read is `scan-failed`. */
export async function assessTaskPacket(
  req: PublicPacketRequest,
  deps: PublicPacketDeps,
): Promise<AssessPublicPacketResult> {
  const card = req.shown ??
    (await runJson<PublicTaskCard>(deps.bbCli, ["tasks", "show", req.taskKey, "--json"], {
      timeoutMs: TASK_SHOW_TIMEOUT_MS,
    }).catch(() => null));
  const specSections = await contractSpecSections(req.taskKey, deps).catch(() => null);
  const designCheckPacket = designCheckPacketOf(deps.store.getTask?.(req.taskKey));
  // The stored text is `<instructions>\n\n<design_check_packet>`; the packet
  // gets its own section, so it is taken off here.
  let instructions = req.instructions?.trim() ? req.instructions : null;
  if (instructions && designCheckPacket && instructions.endsWith(designCheckPacket)) {
    instructions = instructions.slice(0, -designCheckPacket.length).trimEnd() || null;
  }
  const result = await assessPublicPacket({
    title: card?.task?.title ?? "",
    description: card?.task?.description ?? "",
    instructions: instructions?.trimEnd() ?? null,
    designCheckPacket: designCheckPacket ?? null,
    specSections: specSections ?? [],
    attachments: [
      ...(card?.task ? rawAttachments(card, deps.bbCli) : [unreadable("task-card")]),
      ...(specSections ? [] : [unreadable("spec-sections")]),
    ],
    savedPaths: req.savedPaths ?? [],
    changedFiles: req.diffs.paths,
    diffFailed: req.diffs.unreadable,
    confidentialPaths: req.confidentialPaths,
    dlpOptions: standDlpOptions(req, deps),
  });
  deps.log?.info?.(
    formatPublicEgressLog({
      action: "assessed",
      taskKey: req.taskKey,
      verdict: result.verdict,
      reasons: result.reasons,
      counts: result.counts,
    }),
  );
  return result;
}

/** Assess the packet of a stored delegation and keep the record in its
 * `attach` (the `denied` mark survives, §64.5 п.8). */
export async function assessRowPacket(
  row: DelegationRow,
  input: {
    policy: Pick<Policy, "confidentialPaths"> | null | undefined;
    diffs: Pick<CollectedTaskDiffs, "paths" | "unreadable">;
    shown?: PublicTaskCard;
  },
  deps: PublicPacketDeps,
): Promise<AssessPublicPacketResult> {
  const attach = deps.store.get(row.id)?.attach ?? row.attach;
  const paths = (parseDelegateAttach(attach) as { paths?: unknown }).paths;
  const result = await assessTaskPacket(
    {
      taskKey: row.task_key,
      instructions: attachDispatchInstructions(attach),
      savedPaths: Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [],
      diffs: input.diffs,
      confidentialPaths: input.policy?.confidentialPaths,
      threadIds: [row.coordinator_thread_id, row.thread_id],
      ...(input.shown ? { shown: input.shown } : {}),
    },
    deps,
  );
  deps.store.setAttach(
    row.id,
    withPublicEgress(deps.store.get(row.id)?.attach ?? attach, result.attachRecord),
  );
  return result;
}

/** §64.3 п.6: the packet of one delegation is assessed once, when the route
 * choice first reaches a guarded route. */
export function lazyRowVerdict(
  row: DelegationRow,
  input: {
    policy: Pick<Policy, "confidentialPaths"> | null | undefined;
    diffs: () => Promise<Pick<CollectedTaskDiffs, "paths" | "unreadable">>;
  },
  store: DelegationStore,
  /** Resolved only when the packet is really assessed. */
  deps: () => Promise<PublicPacketDeps>,
): () => Promise<PublicEgressAttach> {
  return async () =>
    attachPublicEgress(store.get(row.id)?.attach ?? row.attach) ??
    (await assessRowPacket(row, { policy: input.policy, diffs: await input.diffs() }, await deps()))
      .attachRecord;
}

/** The §64.4 inputs of one candidate route of a stored delegation. */
export interface GuardedGateInputs {
  guarded: boolean;
  guardedConfigViolation: string | null;
  egressVerdict: PublicEgressAttach | null;
  publicEgressDenied: boolean;
  egressGuardReady?: boolean;
  /** Set for a guarded route only: `bwrap` is probed although the general
   * `snapshot-sandbox` mode is off. */
  sandboxAvailable?: boolean;
}

export interface GuardedRouteArgs {
  row: DelegationRow;
  route: PolicyRoute | Pick<PolicyRoute, "provider">;
  preset: { providerId?: string | null; model?: string | null; modelId?: string | null } | null;
  policy: Policy | null | undefined;
  projectId: string | null | undefined;
  levelRole?: string;
  /** §64.2 п.7: the mode is read at every choice of a route. */
  workGraphStrict: boolean;
  /** §64.4 п.1: an earlier candidate already closed every `public` route. */
  allPublicClosed?: boolean;
}

/** The synchronous half: complete for every route that is not admitted
 * behind the guard, so an ordinary launch keeps its policy read, gate and
 * refusal in one turn (§33.0). */
export function guardedRouteState(
  args: GuardedRouteArgs,
  store: DelegationStore,
): { cls: GuardedRouteClassification; gate: GuardedGateInputs; needsAssessment: boolean } {
  const { row, policy } = args;
  const cls = classifyGuardedRoute({
    route: args.route,
    preset: args.preset,
    policy,
    projectId: args.projectId,
    levelName: row.level,
    levelRole: args.levelRole,
    noCode: row.no_code === 1,
    workGraphStrict: args.workGraphStrict,
  });
  const attach = store.get(row.id)?.attach ?? row.attach;
  return {
    cls,
    gate: {
      guarded: cls.guarded,
      guardedConfigViolation: cls.configViolation ?? null,
      egressVerdict: attachPublicEgress(attach),
      publicEgressDenied: args.allPublicClosed === true || isPublicEgressDenied(attach),
    },
    needsAssessment: cls.guarded && !cls.configViolation,
  };
}

/** The live half of a guarded route: `bwrap`, the guard and the verdict. */
export async function completeGuardedGate(
  gate: GuardedGateInputs,
  args: GuardedRouteArgs & {
    routeName: string;
    gatewayId: string | undefined;
    unconfirmedRepository?: boolean;
    /** The admission this decision already probed, when there is one. */
    sandbox?: SandboxAdmission;
    verdict: () => Promise<PublicEgressAttach>;
  },
  deps: {
    store: DelegationStore;
    publicEgress?: Pick<PublicEgressRuntime, "checkRouteReady">;
    now?: () => number;
  },
): Promise<GuardedGateInputs> {
  const sandbox = args.sandbox?.implemented
    ? args.sandbox
    : await sandboxAdmission(deps.store, args.policy, { implemented: true, now: deps.now });
  const egressGuardReady = Boolean(
    args.gatewayId && deps.publicEgress &&
      (await deps.publicEgress.checkRouteReady(args.gatewayId)).ok,
  );
  const live = { ...gate, egressGuardReady, sandboxAvailable: sandbox.available(args.routeName) };
  // Rows 3–5 of §64.4 refuse without a verdict; an unknown project must not
  // leave a `scan-failed` record behind.
  if (gate.publicEgressDenied || !args.projectId || args.unconfirmedRepository === true) return live;
  const egressVerdict = await args.verdict();
  return {
    ...live,
    egressVerdict,
    publicEgressDenied: isPublicEgressDenied(deps.store.get(args.row.id)?.attach ?? args.row.attach),
  };
}

/** Both halves for the loops that already await between candidates. */
export async function guardedGateInputs(
  args: Omit<Parameters<typeof completeGuardedGate>[1], "gatewayId">,
  deps: Parameters<typeof completeGuardedGate>[2],
): Promise<{ cls: GuardedRouteClassification; gate: GuardedGateInputs }> {
  const { cls, gate, needsAssessment } = guardedRouteState(args, deps.store);
  return {
    cls,
    gate: needsAssessment
      ? await completeGuardedGate(gate, { ...args, gatewayId: cls.gatewayId }, deps)
      : gate,
  };
}

/** A round launched behind the guard: its packet was assessed and it was
 * admitted in `snapshot-sandbox` mode (a reissue to a trusted route resets
 * the mode, §33.0 п.4). */
export function isGuardedRound(attach: string | null | undefined): boolean {
  return attachPublicEgress(attach) !== null &&
    attachZeroLeakLaunch(attach).executionMode === "snapshot-sandbox";
}
