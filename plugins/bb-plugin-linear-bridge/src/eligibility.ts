export interface Role { role: string; source: string | null; base?: string }
export interface Candidate {
  parentThreadId: string | null;
  deletedAt?: number | null;
  archivedAt: number | null;
}
export function hasCoordinatorRole(role: Role) {
  return role.role === "orchestrator" || role.base === "orchestrator";
}
export function isMirrorCandidate(thread: Candidate, role: Role, teamKey: string | null) {
  return !!teamKey && thread.parentThreadId === null && thread.archivedAt === null &&
    !thread.deletedAt && hasCoordinatorRole(role);
}

export function confirmsDeletion(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const response = error as { status?: number; code?: string };
  return response.status === 404 && response.code === "thread_not_found";
}
