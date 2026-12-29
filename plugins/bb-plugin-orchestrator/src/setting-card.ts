/**
 * orchestrator §51.2–§51.3 (PLUG-581): rules shared by the setting alert card
 * (`app.tsx`) and the server. Both sides derive the outcome from the registry
 * record, never from the form answer. This module must stay free of Node and
 * React imports: the UI bundle loads it.
 */

export type SettingCardKind = "critical" | "exec";
export type SettingCardAction = "keep" | "revert" | "accept";
export type SettingCardOutcome =
  | "kept"
  | "accepted"
  | "reverted"
  | "superseded"
  | "stale"
  | "pending";

/** The record a card was opened for, as carried by its payload. */
export interface SettingCardRef {
  recordId: number;
  kind: string;
  setting: string;
  revision: number;
  newValueHash: string;
}

/** The registry record, as returned by `listSettingConfirmations`. */
export interface SettingCardRecord {
  id: number;
  kind: SettingCardKind;
  setting: string;
  revision: number;
  newHash: string;
  state: "pending" | "kept" | "reverted" | "superseded" | "stale";
}

type SettingCardItem = Omit<SettingCardRecord, "state"> & { confirmToken?: string };

/** The two RPC methods of the settings window (§45.2 п.6), as the card uses them. */
export interface SettingCardRpc {
  list(input: { recordId: number; peek?: boolean }): Promise<{
    items: SettingCardItem[];
    record?: SettingCardRecord | null;
  }>;
  confirm(input: {
    id: number;
    action: SettingCardAction;
    confirmToken: string;
  }): Promise<{ ok: true } | { ok: false; reason: "stale" }>;
}

/** `null` — the payload does not name a record, so the card is stale. */
export function readSettingCardRef(payload: unknown): SettingCardRef | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { recordId, kind, setting, revision, newValueHash } = payload as Record<string, unknown>;
  return typeof recordId === "number" && typeof kind === "string" &&
      typeof setting === "string" && typeof revision === "number" &&
      typeof newValueHash === "string"
    ? { recordId, kind, setting, revision, newValueHash }
    : null;
}

function sameRecord(ref: SettingCardRef, record: Omit<SettingCardRecord, "state">): boolean {
  return record.id === ref.recordId && record.kind === ref.kind &&
    record.setting === ref.setting && record.revision === ref.revision &&
    record.newHash === ref.newValueHash;
}

/** §51.2 п.4: the only mapping from a record to `keepalive.settingCard.outcome.*`. */
export function settingCardOutcome(
  ref: SettingCardRef | null,
  record: SettingCardRecord | null | undefined,
): SettingCardOutcome {
  if (!ref || !record || !sameRecord(ref, record)) return "stale";
  return record.state === "kept" && record.kind === "exec" ? "accepted" : record.state;
}

/** Reads the record without issuing a key. Rejects when the RPC fails. */
export async function peekSettingCard(
  rpc: SettingCardRpc,
  ref: SettingCardRef | null,
): Promise<SettingCardOutcome> {
  if (!ref) return "stale";
  const { record } = await rpc.list({ recordId: ref.recordId, peek: true });
  return settingCardOutcome(ref, record);
}

/**
 * §51.2 п.3: the decision button. Resolves with the final outcome, after which
 * the card closes itself. Rejects when no decision was made and the buttons
 * must stay.
 */
export async function decideSettingCard(
  rpc: SettingCardRpc,
  ref: SettingCardRef | null,
  action: SettingCardAction,
): Promise<Exclude<SettingCardOutcome, "pending">> {
  if (!ref) return "stale";
  const { items, record } = await rpc.list({ recordId: ref.recordId });
  const before = settingCardOutcome(ref, record);
  if (before !== "pending") return before;
  const confirmToken = items.find((item) => sameRecord(ref, item))?.confirmToken;
  if (!confirmToken) throw new Error("no confirmation key for the pending record");
  const result = await rpc.confirm({ id: ref.recordId, action, confirmToken });
  if (result.ok) {
    return action === "revert" ? "reverted" : action === "accept" ? "accepted" : "kept";
  }
  const after = await peekSettingCard(rpc, ref);
  if (after === "pending") throw new Error("the record is still pending after a stale decision");
  return after;
}
