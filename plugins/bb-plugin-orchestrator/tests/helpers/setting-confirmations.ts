import assert from "node:assert/strict";
import type { FakePluginHost } from "@get-bb/plugin-sdk/testing";

type Harness = FakePluginHost["harness"];
type Card = Harness["pendingInteractions"][number];
export type ListedSettingChange = {
  id: number;
  kind: "critical" | "exec";
  setting: string;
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

export async function dismissAndConfirmSetting(harness: Harness, card: Card, action: "keep" | "revert") {
  harness.submitInteraction(card.id, { action: "dismiss" });
  const item = await settingChange(harness, String((card.payload as { setting: string }).setting));
  assert.deepEqual(await decideSettingChange(harness, item, action), { ok: true });
}

export function criticalSettingCards(harness: Harness): Card[] {
  return harness.pendingInteractions.filter((card) =>
    card.rendererId === "orchestrator-settings-alert" && (card.payload as { kind?: string }).kind !== "exec",
  );
}
