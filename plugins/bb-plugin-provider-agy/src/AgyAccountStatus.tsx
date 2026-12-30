/**
 * The pool account in the thread's Info tab (provider-agy-acp §13.7): the row,
 * its popover and the last switch. What to say is decided by the pure
 * functions of account-status-contract.ts; the components only draw it. The
 * chat and the composer show nothing — the short form lives in the model menu
 * (§13.11).
 *
 * A thread of another provider costs nothing: no request and no DOM.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  experimental_DetailRow as DetailRow,
  experimental_copyToClipboard,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  experimental_useThreadExtensionState,
  useSettings,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import {
  ACCOUNT_STATE_KIND,
  DEFAULT_PRESERVE_WAIT_MS,
  accountOf,
  accountPillView,
  countdownTickMs,
  effectiveStatus,
  formatCountdown,
  mergeAccountStatus,
  nextDeadlineMs,
  parkedReasonText,
  parseAccountState,
  poolCounts,
  preferredIsUsable,
  rpcContract,
  selectionRefusalText,
  switchReasonText,
  type AccountPillView,
  type AccountSelectionResult,
  type AgyAccountState,
  type AgyPoolAccount,
  type MergedAccountStatus,
} from "./account-status-contract.js";

declare const __BB_PLUGIN_ID__: string | undefined;

/** Portaled content leaves the plugin root; without these its styles do too. */
const PORTAL_SCOPE = {
  "data-bb-portaled-overlay": "",
  "data-bb-plugin-root": "",
  ...(typeof __BB_PLUGIN_ID__ === "string"
    ? { "data-bb-plugin": __BB_PLUGIN_ID__ }
    : {}),
};

interface AccountView {
  threadId: string;
  merged: MergedAccountStatus;
  pill: AccountPillView | null;
  nowMs: number;
  isAgyThread: boolean;
  isFetching: boolean;
  refetch: () => void;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

/**
 * The clock behind the countdowns. It runs only while something is due or
 * the details are open, once a second within the last hour before the
 * deadline and every 15 seconds before that.
 */
function useClock(deadlineOf: (nowMs: number) => number | null, open: boolean) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const deadlineMs = deadlineOf(nowMs);
  const tickMs =
    deadlineMs !== null
      ? countdownTickMs(deadlineMs, nowMs)
      : open
        ? 15_000
        : null;
  useEffect(() => {
    if (tickMs === null) {
      return;
    }
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), tickMs);
    return () => clearInterval(timer);
  }, [tickMs, deadlineMs]);
  return { nowMs, deadlineMs };
}

function useAccountView(
  threadId: string,
  live: AgyAccountState | null,
  options: { enabled: boolean; open: boolean },
): AccountView {
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: "accountStatus",
    // The server fills in the thread's own host and next model.
    input: { threadId, model: null, hostId: null, environmentId: null },
    enabled: options.enabled,
  });
  const settings = useSettings();
  const waitMinutes = settings.values?.preserveContextWaitMinutes;
  const preserveWaitMs =
    typeof waitMinutes === "number" && waitMinutes >= 0
      ? waitMinutes * 60_000
      : DEFAULT_PRESERVE_WAIT_MS;
  const merged = mergeAccountStatus(live, query.data ?? null);
  const { nowMs, deadlineMs } = useClock(
    (now) => nextDeadlineMs(merged, now),
    options.open,
  );
  const refetch = (): void => {
    void query.refetch();
  };
  // One refresh per deadline: when it has passed, the pool looks different.
  const armedMs = useRef<number | null>(null);
  useEffect(() => {
    const passed = armedMs.current;
    armedMs.current = deadlineMs;
    if (passed !== null && passed !== deadlineMs && passed <= nowMs) {
      refetch();
    }
  }, [deadlineMs, nowMs]);
  return {
    threadId,
    merged,
    pill: accountPillView(merged, nowMs, preserveWaitMs),
    nowMs,
    isAgyThread: live !== null || query.data?.isAgyThread === true,
    isFetching: query.isFetching,
    refetch,
  };
}

/**
 * The slot does not know the thread's provider. A thread the sidebar already
 * names as somebody else's is not asked about at all; one it does not list
 * (hidden, child, archived) is sorted out by the server.
 */
function useSlotView(threadId: string, open: boolean): AccountView | null {
  const live = parseAccountState(
    experimental_useThreadExtensionState(threadId, ACCOUNT_STATE_KIND),
  );
  const sidebar = experimental_useSidebarThreads();
  const row =
    sidebar.status === "ready"
      ? sidebar.threads.find((thread) => thread.id === threadId)
      : undefined;
  const foreign = row !== undefined && row.providerId !== "agy" && live === null;
  const view = useAccountView(threadId, live, { enabled: !foreign, open });
  return foreign || !view.isAgyThread || view.pill === null ? null : view;
}

// ---------------------------------------------------------------------------
// The row's button and its popover
// ---------------------------------------------------------------------------

const PILL_TONE: Record<AccountPillView["tone"], string> = {
  ok: "text-muted-foreground",
  wait: "text-foreground",
  bad: "text-destructive",
  muted: "text-muted-foreground",
};

function PillPopover({
  view,
  open,
  onOpenChange,
}: {
  view: AccountView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (view.pill === null) {
    return null;
  }
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          title={view.pill.title}
          aria-label={`Аккаунт Antigravity: ${view.pill.title}`}
          className={`inline-flex h-7 max-w-72 min-w-0 items-center rounded-md px-2 text-xs tabular-nums hover:bg-accent hover:text-accent-foreground ${PILL_TONE[view.pill.tone]}`}
        >
          <span className="truncate">{view.pill.text}</span>
        </button>
      </Popover.Trigger>
      <DetailsPopover view={view} />
    </Popover.Root>
  );
}

function DetailsPopover({ view }: { view: AccountView }) {
  return (
    <Popover.Portal>
      <Popover.Content
        {...PORTAL_SCOPE}
        align="end"
        sideOffset={6}
        collisionPadding={8}
        className="z-50 w-96 max-w-[calc(100vw-1rem)] rounded-md border bg-popover p-3 text-popover-foreground shadow-md outline-none"
      >
        <AccountDetails view={view} />
      </Popover.Content>
    </Popover.Portal>
  );
}

// ---------------------------------------------------------------------------
// Details
// ---------------------------------------------------------------------------

const STATUS_TEXT: Record<AgyAccountState["status"], string> = {
  active: "работает",
  "waiting-preserve": "ждёт сброса",
  cooling: "квота закрыта",
  deferred: "отложен до сброса",
  parked: "припаркован",
};

const POOL_STATUS_TEXT: Record<AgyPoolAccount["status"], string> = {
  free: "свободен",
  cooling: "квота закрыта",
  parked: "припаркован",
  disabled: "отключён",
  unavailable: "установка недоступна",
  unsupported: "нет выбранной модели",
};

const POOL_STATUS_TONE: Record<AgyPoolAccount["status"], string> = {
  free: "text-primary",
  cooling: "text-muted-foreground",
  parked: "text-destructive",
  disabled: "text-muted-foreground",
  unavailable: "text-destructive",
  unsupported: "text-muted-foreground",
};

function exactTime(ms: number): string {
  return new Date(ms).toLocaleString();
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 text-right break-words tabular-nums">
        {children}
      </span>
    </div>
  );
}

function Badge({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className="shrink-0 rounded border px-1 text-[10px] text-muted-foreground tabular-nums"
    >
      {children}
    </span>
  );
}

const SMALL_BUTTON =
  "shrink-0 rounded-md border px-2 py-0.5 text-xs hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50";

function resetText(untilMs: number | null, nowMs: number): string {
  return untilMs !== null && untilMs > nowMs
    ? `${formatCountdown(untilMs - nowMs)} · ${exactTime(untilMs)}`
    : "открыта";
}

function AccountDetails({ view }: { view: AccountView }) {
  return (
    <div className="flex flex-col gap-3 text-xs leading-relaxed">
      <CurrentAccount view={view} />
      <LastSwitch view={view} />
      <ShortWait view={view} />
      <AccountPicker view={view} />
    </div>
  );
}

function CurrentAccount({ view }: { view: AccountView }) {
  const { merged, nowMs } = view;
  const [copied, setCopied] = useState(false);
  const preferred = merged.preferredAccountLabel;
  const usable = preferredIsUsable(merged);
  const label = merged.accountLabel;
  const row = accountOf(merged.accounts, label);
  return (
    <section className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 font-medium break-all">
          {label ?? "Аккаунт не выбран"}
        </span>
        {label !== null ? (
          <button
            type="button"
            className={SMALL_BUTTON}
            onClick={() => {
              void experimental_copyToClipboard({ text: label }).then(setCopied);
            }}
          >
            {copied ? "Скопировано" : "Копировать"}
          </button>
        ) : null}
      </div>
      <Line label="Режим">
        {preferred !== null && usable
          ? "Выбран вручную"
          : "Режим Авто (пул)"}
      </Line>
      {preferred !== null && !usable ? (
        <p className="text-destructive">Выбранный {preferred} недоступен</p>
      ) : null}
      {label !== null ? (
        <Line label="Статус">
          {STATUS_TEXT[effectiveStatus(merged, nowMs).status]}
        </Line>
      ) : null}
      {row !== null ? <Line label="Приоритет">{row.priority}</Line> : null}
      {(merged.install ?? row?.install ?? null) !== null ? (
        <Line label="Установка">{merged.install ?? row?.install}</Line>
      ) : null}
      {row?.parkedReason != null ? (
        <Line label="Парковка">{parkedReasonText(row.parkedReason)}</Line>
      ) : null}
      {row !== null && row.parkedReason === null ? (
        <>
          <Line label="Gemini">
            {resetText(row.geminiCooldownUntilMs, nowMs)}
          </Line>
          <Line label="Claude / 3P">
            {resetText(row.threePartyCooldownUntilMs, nowMs)}
          </Line>
        </>
      ) : null}
    </section>
  );
}

function LastSwitch({ view }: { view: AccountView }) {
  const { merged, nowMs } = view;
  const { switched, nextCandidateLabel } = merged;
  if (switched === null && nextCandidateLabel === null) {
    return null;
  }
  const old =
    switched === null ? null : accountOf(merged.accounts, switched.from);
  const oldUntil =
    old !== null
      ? old.selectedModelCooldownUntilMs
      : (switched?.resetAtMs ?? null);
  return (
    <section className="flex flex-col gap-1 border-t pt-2">
      {switched !== null ? (
        <>
          <div className="font-medium break-all">
            {switched.from} → {merged.accountLabel}
          </div>
          <Line label="Причина">{switchReasonText(switched.reason)}</Line>
          {switched.atMs !== null ? (
            <Line label="Когда">{exactTime(switched.atMs)}</Line>
          ) : null}
          <Line label="Старый аккаунт">
            {oldUntil !== null && oldUntil > nowMs
              ? `сброс ${resetText(oldUntil, nowMs)}`
              : old !== null
                ? old.parkedReason !== null
                  ? parkedReasonText(old.parkedReason)
                  : POOL_STATUS_TEXT[old.status]
                : "нет в пуле"}
          </Line>
        </>
      ) : null}
      {nextCandidateLabel !== null ? (
        <Line label="Следующий при переключении">{nextCandidateLabel}</Line>
      ) : null}
    </section>
  );
}

/** The reason of a refused write, or the transport's own failure. */
function useRefusal() {
  const [text, setText] = useState<string | null>(null);
  const run = (call: Promise<AccountSelectionResult>): void => {
    setText(null);
    call.then(
      (result) => {
        if (!result.ok) {
          setText(selectionRefusalText(result.reason));
        }
      },
      () => setText(selectionRefusalText(null)),
    );
  };
  return { text, run };
}

function ShortWait({ view }: { view: AccountView }) {
  const { merged, nowMs, threadId } = view;
  const skip = experimental_useRpcMutation({
    contract: rpcContract,
    method: "skipPreserveWait",
  });
  const refusal = useRefusal();
  const { status, untilMs } = effectiveStatus(merged, nowMs);
  if (
    status !== "waiting-preserve" ||
    untilMs === null ||
    merged.nextCandidateLabel === null
  ) {
    return null;
  }
  return (
    <section className="flex flex-col gap-1.5 border-t pt-2">
      <Line label="Продолжит сам через">
        {formatCountdown(untilMs - nowMs)}
      </Line>
      <button
        type="button"
        className={SMALL_BUTTON}
        disabled={skip.isPending}
        onClick={() => refusal.run(skip.mutate({ threadId }))}
      >
        Не ждать — переключить на свободный
      </button>
      <p className="text-muted-foreground">
        Разговор продолжится на другом аккаунте по краткой сводке
      </p>
      {refusal.text !== null ? (
        <p className="text-destructive">{refusal.text}</p>
      ) : null}
    </section>
  );
}

function AccountPicker({ view }: { view: AccountView }) {
  const { merged, threadId } = view;
  const select = experimental_useRpcMutation({
    contract: rpcContract,
    method: "selectAccount",
  });
  const refusal = useRefusal();
  const preferred = merged.preferredAccountLabel;
  const locked = select.isPending;
  const choose = (accountLabel: string | null): void => {
    refusal.run(
      select.mutate({
        threadId,
        hostId: null,
        environmentId: null,
        accountLabel,
      }),
    );
  };
  const { free, eligible } = poolCounts(merged.accounts);
  return (
    <section className="flex flex-col gap-1 border-t pt-2">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Выбор аккаунта</span>
        <button
          type="button"
          className={SMALL_BUTTON}
          title="Обновить"
          aria-label="Обновить список аккаунтов"
          disabled={view.isFetching}
          onClick={view.refetch}
        >
          ↻
        </button>
      </div>
      {!merged.hostAvailable ? (
        <p className="text-muted-foreground">Хост недоступен</p>
      ) : (
        <div
          role="radiogroup"
          aria-label="Аккаунт"
          className="flex max-h-64 flex-col overflow-y-auto"
        >
          <PickerRow
            checked={preferred === null}
            disabled={locked}
            onSelect={() => choose(null)}
          >
            <span className="min-w-0 flex-1 truncate">
              auto (пул по приоритету)
            </span>
            <Badge>
              Свободно под модель: {free}/{eligible}
            </Badge>
          </PickerRow>
          {merged.accounts.map((account) => (
            <PickerRow
              key={account.label}
              checked={preferred === account.label}
              disabled={
                locked ||
                !(
                  account.status === "free" ||
                  (account.label === merged.accountLabel &&
                    account.status !== "parked")
                )
              }
              title={`${account.label} — ${POOL_STATUS_TEXT[account.status]}`}
              onSelect={() => choose(account.label)}
            >
              <span
                aria-hidden="true"
                className={`shrink-0 ${POOL_STATUS_TONE[account.status]}`}
              >
                ●
              </span>
              <span className="min-w-0 flex-1 truncate">{account.label}</span>
              <Badge title="Приоритет">{account.priority}</Badge>
              <AccountBadges account={account} nowMs={view.nowMs} />
            </PickerRow>
          ))}
        </div>
      )}
      {refusal.text !== null ? (
        <p className="text-destructive">{refusal.text}</p>
      ) : null}
      {preferred !== null &&
      preferred !== merged.accountLabel &&
      preferredIsUsable(merged) ? (
        <p className="text-muted-foreground">
          Переедет со следующим сообщением, разговор продолжится по краткой
          сводке
        </p>
      ) : null}
    </section>
  );
}

function PickerRow({
  checked,
  disabled,
  title,
  onSelect,
  children,
}: {
  checked: boolean;
  disabled: boolean;
  title?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      title={title}
      onClick={onSelect}
      className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-60 ${checked ? "bg-accent text-accent-foreground" : ""}`}
    >
      <span aria-hidden="true" className="w-3 shrink-0">
        {checked ? "✓" : ""}
      </span>
      {children}
    </button>
  );
}

function AccountBadges({
  account,
  nowMs,
}: {
  account: AgyPoolAccount;
  nowMs: number;
}) {
  if (account.parkedReason !== null) {
    return <Badge>{parkedReasonText(account.parkedReason)}</Badge>;
  }
  const badge = (name: string, untilMs: number | null): ReactNode =>
    untilMs !== null && untilMs > nowMs ? (
      <Badge title={`${name}: сброс ${exactTime(untilMs)}`}>
        {name} {formatCountdown(untilMs - nowMs)}
      </Badge>
    ) : (
      <Badge title={`${name}: открыта`}>{name} ✓</Badge>
    );
  return (
    <>
      {badge("Gemini", account.geminiCooldownUntilMs)}
      {badge("Claude / 3P", account.threePartyCooldownUntilMs)}
    </>
  );
}

// ---------------------------------------------------------------------------
// The slot
// ---------------------------------------------------------------------------

export function AgyAccountInfoRow({ threadId }: ExperimentalThreadInfoProps) {
  const [open, setOpen] = useState(false);
  const view = useSlotView(threadId, open);
  if (view === null) {
    return null;
  }
  const { switched, accountLabel } = view.merged;
  return (
    <>
      <DetailRow label="Antigravity account">
        <PillPopover view={view} open={open} onOpenChange={setOpen} />
      </DetailRow>
      {switched !== null ? (
        <DetailRow label="Last account switch" align="start">
          <span
            className="break-words"
            title={`${switched.from} → ${accountLabel ?? "?"}`}
          >
            {switched.from} → {accountLabel} · {switchReasonText(switched.reason)}
            {switched.atMs !== null ? ` · ${exactTime(switched.atMs)}` : ""}
          </span>
        </DetailRow>
      ) : null}
    </>
  );
}
