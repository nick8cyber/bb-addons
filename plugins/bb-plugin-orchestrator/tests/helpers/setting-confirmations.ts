import assert from "node:assert/strict";
import type { FakePluginHost } from "@get-bb/plugin-sdk/testing";

type Harness = FakePluginHost["harness"];
type Card = Harness["pendingInteractions"][number];
export type ListedSettingChange = {
  id: number;
  kind: "critical" | "exec";
  setting: string;
  revision: number;
  newHash: string;
  oldDisplay: string;
  newDisplay: string;
  confirmToken: string;
};

export async function listSettingChanges(harness: Harness): Promise<ListedSettingChange[]> {
  const result = await harness.callRpc("listSettingConfirmations", {}) as { items: ListedSettingChange[] };
  return result.items;
}

export async function settingChange(harness: Harness, setting: string): Promise<ListedSettingChange> {
  const item = (await listSettingChanges(harness)).find((candidate) => candidate.setting === setting);
  assert.ok(item, `missing pending setting confirmation for ${setting}`);
  return item;
}

export function decideSettingChange(
  harness: Harness,
  item: ListedSettingChange,
  action: "keep" | "revert" | "accept",
): Promise<unknown> {
  return harness.callRpc("confirmSettingChange", { id: item.id, confirmToken: item.confirmToken, action });
}

/** The same calls the card's decision button makes: list → confirm → close. */
export async function decideOnCard(harness: Harness, card: Card, action: "keep" | "revert" | "accept") {
  const { recordId } = card.payload as { recordId: number };
  const { items } = await harness.callRpc("listSettingConfirmations", { recordId }) as { items: ListedSettingChange[] };
  assert.equal(items.length, 1);
  assert.deepEqual(await decideSettingChange(harness, items[0]!, action), { ok: true });
  harness.submitInteraction(card.id, { action: "closed" });
}

export function assertCardClosed(harness: Harness, card: Card) {
  assert.equal(harness.pendingInteractions.some((open) => open.id === card.id), false, "the replaced card must be closed");
}

export function criticalSettingCards(harness: Harness): Card[] {
  return harness.pendingInteractions.filter((card) =>
    card.rendererId === "orchestrator-settings-alert" && (card.payload as { kind?: string }).kind !== "exec",
  );
}
