import type { Eligibility, Mirror, Phase } from "./store.ts";

export type StateType = "started" | "completed" | "canceled";
export interface Interaction { id: string; kind: string; question: string }
export interface Turn { seq: number; at: number; success: boolean; error?: string }
export type Rule = "R-1" | "R-2" | "R-2a" | "R-3" | "R-4" | "R-5" | "R-5a" | "R-6" |
  "R-7" | "R-7a" | "R-8" | "R-8a" | "R-9" | "R-10" | "R-11" | "R-12" | "R-13" |
  "R-14" | "R-15" | "R-16" | "R-17" | "R-18" | "R-19";

export type Action =
  | { kind: "CreateIssue" | "Bind" | "Unbind" | "SyncTitle" | "SyncDescription" |
      "AddWaitingLabel" | "RemoveWaitingLabel" | "SupersedePending" | "Forward" | "RejectClosed" }
  | { kind: "SetState"; type: StateType }
  | { kind: "ScheduleCheck"; at: number }
  | { kind: "Warn"; code: string }
  | { kind: "PostComment"; type: "waiting" | "failed" | "closed" | "reopened"; interaction?: Interaction };

export interface Facts {
  now: number;
  debounce: number;
  archivedStateType: "completed" | "canceled";
  status?: string;
  role?: Eligibility;
  brief?: string | null;
  permitPlaceholder?: boolean;
  newMirror?: Mirror;
  identifier?: string;
  url?: string;
  stateId?: string;
  turn?: Turn;
  newIdle?: boolean;
  interaction?: Interaction;
  requests?: "open" | "empty" | "unknown";
  activeWork?: number;
  failedAt?: number;
  title?: string;
}

export function decide(mirror: Mirror | undefined, event: Rule, facts: Facts) {
  let next = mirror && { ...mirror };
  const actions: Action[] = [];
  const add = (...items: Action[]) => actions.push(...items);
  const phase = (value: Phase) => {
    if (next && next.phase !== value) {
      next.phase = value;
      next.phase_seq++;
    }
  };
  if (!next || event === "R-18") {
    if (facts.newMirror && (event === "R-18" ||
      (event === "R-1" && typeof facts.brief === "string") ||
      (event === "R-2" && (typeof facts.brief === "string" || facts.permitPlaceholder)))) {
      next = { ...facts.newMirror };
      add({ kind: event === "R-18" ? "Bind" : "CreateIssue" });
    }
    return { next, actions };
  }

  const state = (type: StateType) => add(next.state_managed
    ? { kind: "SetState", type }
    : { kind: "Warn", code: "skipped:state-unmanaged" });
  const clearIdle = () => {
    next.last_idle_at = null;
    next.idle_turn_seq = null;
  };
  const startIdle = () => {
    next.last_idle_at = facts.now;
    next.idle_turn_seq = facts.turn?.seq ?? null;
    add({ kind: "ScheduleCheck", at: facts.now + facts.debounce });
  };
  const endWait = () => {
    phase("working");
    next.waiting_reason = null;
    add({ kind: "RemoveWaitingLabel" });
  };
  const wait = (reason: Mirror["waiting_reason"]) => {
    if (next.phase !== "waiting") {
      phase("waiting");
      next.waiting_episode++;
      add({ kind: "AddWaitingLabel" });
    }
    next.waiting_reason = reason;
  };
  const closed = (reason: "archived" | "deleted") => {
    if (next.phase === "closed" && next.closed_reason === reason) return;
    if (next.phase === "closed") next.phase_seq++;
    phase("closed");
    next.closed_at = facts.now;
    next.closed_reason = reason;
    next.waiting_reason = null;
    clearIdle();
    add({ kind: "RemoveWaitingLabel" });
    state(reason === "deleted" ? "canceled" : facts.archivedStateType);
    add({ kind: "PostComment", type: "closed" });
  };

  switch (event) {
    case "R-2a":
      if (next.first_brief === null && typeof facts.brief === "string") {
        next.first_brief = facts.brief;
        add({ kind: "SyncDescription" });
      }
      break;
    case "R-3":
      phase("working");
      next.identifier = facts.identifier ?? null;
      next.issue_url = facts.url ?? null;
      next.last_written_state_id = facts.stateId ?? null;
      add({ kind: "Bind" });
      break;
    case "R-4":
      if (facts.status === "active") clearIdle();
      if (facts.status === "idle" && facts.newIdle) startIdle();
      break;
    case "R-5":
      if (facts.requests !== "open" && !(facts.requests === "unknown" && next.waiting_reason === "interaction")) {
        clearIdle();
        endWait();
      }
      break;
    case "R-5a":
      clearIdle();
      break;
    case "R-6":
      if (facts.newIdle) startIdle();
      break;
    case "R-7":
      if (facts.status === "idle" && facts.requests !== "open" && next.last_idle_at !== null &&
        facts.now - next.last_idle_at >= facts.debounce && facts.activeWork === 0) {
        wait("idle");
        add({ kind: "PostComment", type: "waiting" });
      }
      break;
    case "R-7a":
      if (facts.requests !== "empty" || facts.status !== "idle") break;
      if (next.waiting_reason === "failed") {
        const turn = facts.turn;
        if (!turn?.success || !(next.failed_turn_seq !== null
          ? turn.seq > next.failed_turn_seq
          : next.failed_at !== null && turn.at > next.failed_at)) break;
        endWait();
        startIdle();
      } else if (next.waiting_reason === "idle" && (facts.newIdle || (facts.activeWork ?? 0) > 0)) {
        endWait();
        if (facts.newIdle) startIdle();
      }
      break;
    case "R-8":
      if (facts.interaction) {
        wait("interaction");
        add({ kind: "PostComment", type: "waiting", interaction: facts.interaction });
      }
      break;
    case "R-8a":
      if (facts.requests === "empty" && next.waiting_reason === "interaction") endWait();
      break;
    case "R-9":
      if (next.waiting_reason !== "failed") {
        wait("failed");
        next.failed_at = facts.failedAt ?? facts.now;
        next.failed_turn_seq = facts.turn?.seq ?? null;
        add({ kind: "PostComment", type: "failed" });
      }
      break;
    case "R-10":
      closed("archived");
      break;
    case "R-11":
      closed("deleted");
      break;
    case "R-12":
      if (next.closed_reason === "archived") {
        phase("working");
        next.closed_at = next.closed_reason = null;
        state("started");
        add({ kind: "PostComment", type: "reopened" });
      }
      break;
    case "R-13":
      if (facts.title !== next.synced_title) add({ kind: "SyncTitle" });
      break;
    case "R-14":
      add({ kind: next.phase === "closed" ? "RejectClosed" : "Forward" });
      break;
    case "R-15":
      if (next.state_managed && facts.stateId && facts.stateId !== next.last_written_state_id) {
        next.state_managed = 0;
        add({ kind: "Warn", code: "state-taken-over" });
      }
      break;
    case "R-16":
      phase("orphaned");
      add({ kind: "Warn", code: "issue-gone" });
      break;
    case "R-17":
      if (next.phase !== "unlinked") {
        phase("unlinked");
        add({ kind: "SupersedePending" }, { kind: "RemoveWaitingLabel" }, { kind: "Unbind" });
      }
      break;
    case "R-19":
      if (facts.role) {
        next.eligibility = facts.role;
        if (facts.role !== "unknown") next.last_confirmed_eligibility = Number(facts.role === "eligible");
        if (facts.role === "ineligible") add({ kind: "Warn", code: "mirror-not-coordinator" });
      }
      break;
  }
  return { next, actions };
}
