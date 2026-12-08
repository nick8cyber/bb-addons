import type { Policy } from "./policy.js";

export type ShadowLevelRole =
  | "executor"
  | "auditor"
  | "architect"
  | "researcher"
  | "spec";

/** Роль уровня для зеркала shadow и восстановления spec amendment (§32.5, PLUG-480). */
export function levelRoleForShadow(level: string, policy?: Policy | null): ShadowLevelRole {
  if (level === "architect") return "architect";
  if (level === "spec") return "spec";
  if (level === "research") return "researcher";
  const pl = policy?.levels?.[level];
  if (pl?.role === "architect") return "architect";
  if (pl?.role === "auditor") return "auditor";
  if (pl?.role === "researcher") return "researcher";
  if (pl?.role === "spec") return "spec";
  if (pl?.role === "executor") return "executor";
  if (policy?.reviewByLevel && Object.values(policy.reviewByLevel).includes(level)) {
    return "auditor";
  }
  if (level.includes("review") || level === "audit") return "auditor";
  return "executor";
}
