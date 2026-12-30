/**
 * The `agy` provider declaration — metadata only. The implementation is the
 * bridge in src/provider-bridge.ts, shipped in this plugin's `bb.host`
 * artifact; a declaration without one is refused, because the picker entry
 * would exist and no turn on it could run.
 *
 * Every fact here is a pre-session one the picker and the routes need before
 * a bridge exists. Session behaviour (session restore, fork, where approval
 * is enforced) is reported by the bridge at `initialize`, where it cannot
 * drift from what the code does.
 *
 * Besides the declaration it serves the account RPC (provider-agy-acp §13.6,
 * §13.10): it asks the thread's host for the pool snapshot, remembers the
 * account picked for a thread and hands the pick to the bridge with every
 * command. And it tells agy threads how to treat background commands (§14.1).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  ACCOUNT_STATE_KIND,
  ACCOUNT_STATUS_TAG,
  type AccountSelectionResult,
  type AgyAccountStatus,
  type SelectionRefusal,
  agyAccountStateSchema,
  agyHostContract,
  emptyHostAccountStatus,
  rpcContract,
} from "./src/account-status-contract.js";

/** A pick made in the new-thread composer waits this long for its thread. */
const NEW_THREAD_CHOICE_TTL_MS = 30 * 60_000;
const MAX_THREAD_SELECTIONS = 2_000;
const INVALIDATE_INTERVAL_MS = 400;
const HOST_CALL_TIMEOUT_MS = 5_000;

/** §14.1: a forgotten background command keeps the whole thread busy. */
const BACKGROUND_COMMAND_GUIDE = `Background commands (run_command / manage_task):
- run_command leaves stdin open. Never pass an unchecked $(...) to tail, cat or grep: if it expands to nothing, the command waits on stdin forever. Check that it is non-empty or add < /dev/null.
- For every non-daemon command (IsDaemon: false) that may outlive WaitMsBeforeAsync, set NotificationTimeoutSeconds.
- Before you end a turn, and before you wait for a timer or for the user, if any command went to the background, run manage_task with Action "list" and "kill" the non-daemon tasks you no longer need.
- An unfinished background task keeps the turn open: the thread stays busy and queued messages are not delivered.`;

interface AccountSelection {
  accountLabel: string | null;
  updatedAtMs: number;
}

interface HostQuery {
  hostId: string | null;
  environmentId: string | null;
}

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: agyHostContract });
  /** What the host confirmed per thread; absent means "the server doesn't know". */
  const serverThreadSelections = new Map<string, AccountSelection>();
  const pendingNewThreadByProject = new Map<
    string,
    AccountSelection & { hostId: string }
  >();

  const rememberSelection = (
    threadId: string,
    selection: AccountSelection,
  ): void => {
    // Re-inserted, so the map's order is the age and the first key the oldest.
    serverThreadSelections.delete(threadId);
    serverThreadSelections.set(threadId, selection);
    for (const oldest of serverThreadSelections.keys()) {
      if (serverThreadSelections.size <= MAX_THREAD_SELECTIONS) {
        break;
      }
      serverThreadSelections.delete(oldest);
    }
  };

  const pendingFor = (
    projectId: string,
  ): (AccountSelection & { hostId: string }) | null => {
    const pending = pendingNewThreadByProject.get(projectId);
    if (pending === undefined) {
      return null;
    }
    if (Date.now() - pending.updatedAtMs > NEW_THREAD_CHOICE_TTL_MS) {
      pendingNewThreadByProject.delete(projectId);
      return null;
    }
    return pending;
  };

  bb.settings.define({
    subagentsDisabled: {
      type: "boolean",
      label: "Disable provider subagents",
      description:
        "Prevent agy from starting native subagents (invoke_subagent, swarm, boost) so agents use bb for delegation.",
      default: true,
    },
    memoryEnabled: {
      type: "boolean",
      label: "Antigravity memory",
      description:
        "Allow agy to read and write its native memory (memory/retrieve_memory tools) for bb threads.",
      default: false,
    },
    preserveContextWaitMinutes: {
      type: "number",
      label: "Preserve-context quota wait (minutes)",
      description:
        "When a thread with existing conversation history hits a short quota window on its account, wait up to this many minutes on the same account instead of rotating to another account and losing context (0 rotates immediately).",
      default: 15,
    },
  });
  bb.providers.register({
    id: "agy",
    displayName: "Antigravity (agy)",
    // A plugin-relative .svg path, which bb serves to clients as
    // `/api/v1/system/providers/agy/logo`. A named host glyph ("Zap") carries
    // no bytes, so it produces no logoUrl at all and the picker falls back to
    // a letter tile — which is exactly what it was doing. app.tsx registers
    // the same mark inline for the theme-aware path.
    icon: "./icons/agy.svg",
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      // agy executes a standalone "/compact" user turn in stream-json as its
      // own compaction: the model summarizes the conversation and the stored
      // context shrinks — verified live against agy 1.2.8, where the turn
      // after "/compact" cost a 4k input slice against ~62k before it. The
      // bridge forwards turn prompts verbatim, so bb's built-in compact
      // command lands on agy as-is.
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      // The ACP dialect delivers full/accept-edits only: "auto" has no
      // permissionCli mapping in the generic bridge, and the daemon rejects
      // it at thread.start even when declared — so it is not offered here.
      permissionModes: ["full", "accept-edits"],
      // agy's own ladder; Gemini 4 Pro/Hydrogen also offer xhigh.
      reasoningLevels: ["low", "medium", "high", "xhigh"],
    },
    // What bb says when a host has no working agy. The CLI has no `login`
    // subcommand: running `agy` once is the sign-in, because that is what
    // opens the browser flow (over SSH it prints a URL and takes a pasted
    // code instead). Both hints name the machine on purpose — the credential
    // lives on the host that runs the turn, not in bb.
    strings: {
      signInHint:
        "Run `agy` once on the machine to sign in with a Google account that has Antigravity access.",
      expiredHint:
        "agy's sign-in is no longer valid. Run `agy` on the machine to sign in again.",
      installUrl: "https://antigravity.google/docs/cli/getting-started",
    },
    composerActions: [],
    extensionKinds: { [ACCOUNT_STATE_KIND]: { state: agyAccountStateSchema } },
    // Central provider knob, same contract as codex/claude-code: bb's
    // "Disable provider subagents" setting reaches the bridge as
    // options.providerOptions.providerSubagentsEnabled; the wrapper resolves
    // it against the AGY_DISABLE_SUBAGENTS env override.
    // `=== false` on purpose: the SDK allows `undefined` settings values, and
    // our default is the inverted one (disabled) — native subagents turn on
    // only after an explicit opt-out, never on a missing/unloaded value.
    deriveProviderOptions: (ctx) => ({
      providerSubagentsEnabled: ctx.settings.subagentsDisabled === false,
      providerMemoryEnabled: ctx.settings.memoryEnabled === true,
      // Read-only here: a new thread's pick is bound in `thread.created`.
      ...selectionOptions(serverThreadSelections.get(ctx.threadId)),
      ...(typeof ctx.settings.preserveContextWaitMinutes === "number" &&
      Number.isFinite(ctx.settings.preserveContextWaitMinutes) &&
      ctx.settings.preserveContextWaitMinutes >= 0
        ? {
            preserveContextMaxWaitMs: Math.round(
              ctx.settings.preserveContextWaitMinutes * 60_000,
            ),
          }
        : {}),
    }),
    // The daemon hands this to the ACP wrapper on every thread-bound
    // request; the wrapper rewrites acpLaunchSpec per session (account
    // pool, shim, proxies) before delegating to the generic bridge.
    experimental_bridgeOptions: {
      acpLaunchSpec: {
        displayName: "Antigravity (agy)",
        command: "agy",
        args: ["acp"],
        env: {},
        permissionCli: {
          full: ["--dangerously-skip-permissions"],
          insertAfterArgs: 1,
        },
      },
      acpDialect: "generic",
    },
  });

  // -------------------------------------------------------------------------
  // Account RPC
  // -------------------------------------------------------------------------

  /** Failures are named by kind only: their text can carry paths and labels. */
  const warnHostFailure = (method: string, error: unknown): void => {
    const code = (error as { code?: unknown } | null)?.code;
    const kind =
      typeof code === "string"
        ? code
        : error instanceof Error
          ? error.name
          : typeof error;
    bb.log.warn(`agy account ${method}: the host did not answer (${kind})`);
  };

  /** Null for a thread of another provider, and for one that is gone. */
  const agyThread = async (
    threadId: string,
    signal?: AbortSignal,
  ): Promise<{ hostId: string | null } | null> => {
    try {
      const detail = await bb.sdk.threads.get({
        threadId,
        include: "environment",
        signal,
      });
      if (detail.providerId !== "agy") {
        return null;
      }
      return {
        hostId:
          ("environment" in detail ? detail.environment?.hostId : undefined) ??
          null,
      };
    } catch {
      return null;
    }
  };

  /**
   * The machine whose pool counts. A known host that is offline is never
   * replaced by another one: that one has a pool of its own, and its answer
   * would be false here.
   */
  const targetHostId = async (
    threadHostId: string | null,
    query: HostQuery,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    const known = threadHostId ?? query.hostId;
    if (known !== null) {
      return known;
    }
    if (query.environmentId !== null) {
      const environment = await bb.sdk.environments.get({
        environmentId: query.environmentId,
        signal,
      });
      return environment.hostId;
    }
    const hosts = await bb.sdk.hosts.list({ signal });
    return (
      hosts.find(
        (candidate) =>
          candidate.type !== "ephemeral" && candidate.status === "connected",
      )?.id ?? null
    );
  };

  /** The model the thread's next turn will run on, for slots off the composer. */
  const nextTurnModel = async (
    threadId: string,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    try {
      const options = await bb.sdk.threads.defaultExecutionOptions({
        threadId,
        signal,
      });
      return options?.model ?? null;
    } catch {
      return null;
    }
  };

  const withoutHost = (isAgyThread: boolean): AgyAccountStatus => ({
    ...emptyHostAccountStatus(Date.now()),
    isAgyThread,
    hostAvailable: false,
  });

  const refused = (reason: SelectionRefusal): AccountSelectionResult => ({
    ok: false,
    reason,
    preferredAccountLabel: null,
    preferredAccountUpdatedAtMs: null,
  });

  const invalidator = createInvalidator(() => {
    bb.rpc.experimental_invalidate([ACCOUNT_STATUS_TAG]);
  });

  /** Run a writing host method for an existing agy thread. */
  const changeThread = async (
    threadId: string,
    query: HostQuery,
    method: "selectAccount" | "skipPreserveWait",
    run: (hostId: string) => Promise<AccountSelectionResult>,
  ): Promise<AccountSelectionResult> => {
    const thread = await agyThread(threadId);
    if (thread === null) {
      return refused("not-agy");
    }
    let result: AccountSelectionResult;
    try {
      const hostId = await targetHostId(thread.hostId, query);
      if (hostId === null) {
        return refused("host-unavailable");
      }
      result = await run(hostId);
    } catch (error) {
      warnHostFailure(method, error);
      return refused("host-unavailable");
    }
    if (result.ok) {
      if (result.preferredAccountUpdatedAtMs !== null) {
        // The host's stamp, not ours: the bridge compares it with its own.
        rememberSelection(threadId, {
          accountLabel: result.preferredAccountLabel,
          updatedAtMs: result.preferredAccountUpdatedAtMs,
        });
      }
      invalidator.now();
    }
    return result;
  };

  bb.rpc.register(rpcContract, {
    accountStatus: async (input, context) => {
      const signal = context.experimental_signal;
      const { threadId } = input;
      const thread =
        threadId === null ? null : await agyThread(threadId, signal);
      if (threadId !== null && thread === null) {
        return withoutHost(false);
      }
      const model =
        input.model ??
        (threadId === null ? null : await nextTurnModel(threadId, signal));
      let status: AgyAccountStatus;
      let hostId: string | null;
      try {
        hostId = await targetHostId(thread?.hostId ?? null, input, signal);
        if (hostId === null) {
          return withoutHost(true);
        }
        status = {
          ...(await host.call(
            "accountStatus",
            { threadId, model },
            { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS, signal },
          )),
          isAgyThread: true,
          hostAvailable: true,
        };
      } catch (error) {
        if (!signal.aborted) {
          warnHostFailure("accountStatus", error);
        }
        return withoutHost(true);
      }
      const pending =
        threadId === null && input.projectId !== null
          ? pendingFor(input.projectId)
          : null;
      const known =
        threadId !== null
          ? serverThreadSelections.get(threadId)
          : pending?.hostId === hostId
            ? pending
            : undefined;
      return known !== undefined &&
        known.updatedAtMs > (status.preferredAccountUpdatedAtMs ?? -1)
        ? { ...status, ...selectionOptions(known) }
        : status;
    },

    selectAccount: async (input) => {
      const { threadId, projectId, accountLabel } = input;
      if (threadId !== null) {
        return changeThread(threadId, input, "selectAccount", (hostId) =>
          host.call(
            "selectAccount",
            { threadId, accountLabel },
            { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS },
          ),
        );
      }
      if (projectId === null) {
        return refused("no-project");
      }
      if (accountLabel === null) {
        pendingNewThreadByProject.delete(projectId);
        invalidator.now();
        return {
          ok: true,
          reason: null,
          preferredAccountLabel: null,
          preferredAccountUpdatedAtMs: null,
        };
      }
      let hostId: string | null;
      let refusal: SelectionRefusal | null;
      try {
        hostId = await targetHostId(null, input);
        if (hostId === null) {
          return refused("host-unavailable");
        }
        const status = await host.call(
          "accountStatus",
          { threadId: null, model: null },
          { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS },
        );
        const row = status.accounts.find(
          (account) => account.label === accountLabel,
        );
        refusal = !status.poolConfigured
          ? "pool-off"
          : row === undefined
            ? "unknown-account"
            : row.status === "disabled" || row.status === "parked"
              ? row.status
              : row.status === "unavailable"
                ? "install-unavailable"
                : null;
      } catch (error) {
        warnHostFailure("selectAccount", error);
        return refused("host-unavailable");
      }
      if (refusal !== null) {
        return refused(refusal);
      }
      const updatedAtMs = Date.now();
      pendingNewThreadByProject.set(projectId, {
        accountLabel,
        hostId,
        updatedAtMs,
      });
      invalidator.now();
      return {
        ok: true,
        reason: null,
        preferredAccountLabel: accountLabel,
        preferredAccountUpdatedAtMs: updatedAtMs,
      };
    },

    skipPreserveWait: async ({ threadId }) =>
      changeThread(
        threadId,
        { hostId: null, environmentId: null },
        "skipPreserveWait",
        (hostId) =>
          host.call(
            "skipPreserveWait",
            { threadId },
            { hostId, timeoutMs: HOST_CALL_TIMEOUT_MS },
          ),
      ),
  });

  /**
   * Who gets the pick made in the new-thread composer: a visible root agy
   * thread that no plugin made and nothing was forked into, created after the
   * pick. Bound here rather than on the first command, which may come minutes
   * later — after the next pick, or from an old thread after a plugin reload.
   */
  bb.events.on("thread.created", ({ thread }) => {
    if (
      thread.providerId !== "agy" ||
      thread.parentThreadId !== null ||
      thread.originKind !== null ||
      thread.originPluginId !== null ||
      thread.visibility !== "visible"
    ) {
      return;
    }
    const pending = pendingFor(thread.projectId);
    if (pending === null || thread.createdAt < pending.updatedAtMs) {
      return;
    }
    pendingNewThreadByProject.delete(thread.projectId);
    rememberSelection(thread.id, {
      accountLabel: pending.accountLabel,
      updatedAtMs: pending.updatedAtMs,
    });
    invalidator.soon();
  });

  // Not contributeInstructions: its context does not say whose thread it is.
  bb.agents.configure((context) => ({
    tools: [],
    skills: [],
    ...(context.provider.id === "agy"
      ? { instructions: BACKGROUND_COMMAND_GUIDE }
      : {}),
  }));

  const onAgyThread = ({ thread }: { thread: { providerId: string } }): void => {
    if (thread.providerId === "agy") {
      invalidator.soon();
    }
  };
  bb.events.on("thread.active", onAgyThread);
  bb.events.on("thread.idle", onAgyThread);
  bb.events.on("thread.failed", onAgyThread);
  // This one names no provider.
  bb.events.on("turn.failed", () => invalidator.soon());
  bb.onDispose(() => invalidator.dispose());
}

/** The two fields the bridge and the status answer share, or nothing. */
function selectionOptions(selection: AccountSelection | undefined): {
  preferredAccountLabel?: string | null;
  preferredAccountUpdatedAtMs?: number;
} {
  return selection === undefined
    ? {}
    : {
        preferredAccountLabel: selection.accountLabel,
        preferredAccountUpdatedAtMs: selection.updatedAtMs,
      };
}

/** At most one refresh per interval; the last event is never lost. */
function createInvalidator(run: () => void): {
  now(): void;
  soon(): void;
  dispose(): void;
} {
  let timer: NodeJS.Timeout | null = null;
  let lastAtMs = 0;
  let disposed = false;
  const now = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (!disposed) {
      lastAtMs = Date.now();
      run();
    }
  };
  return {
    now,
    soon(): void {
      if (disposed || timer !== null) {
        return;
      }
      const waitMs = lastAtMs + INVALIDATE_INTERVAL_MS - Date.now();
      if (waitMs <= 0) {
        now();
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        now();
      }, waitMs);
      timer.unref?.();
    },
    dispose(): void {
      disposed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
