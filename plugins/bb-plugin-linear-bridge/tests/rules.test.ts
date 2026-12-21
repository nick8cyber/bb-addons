import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../src/rules.ts";
import type { Facts, Rule } from "../src/rules.ts";
import type { Mirror, Phase } from "../src/store.ts";

const initial = {
  thread_id: "thread", link_id: "link", issue_id: "issue", phase: "working",
  state_managed: 1, phase_seq: 2, waiting_episode: 0, last_idle_at: null,
  first_brief: null, waiting_reason: null, last_written_state_id: "expected",
} as Mirror;
const question = { id: "question", kind: "approval", question: "Proceed?" };
const waiting = { ...initial, phase: "waiting", waiting_reason: "idle" } as const;
const closed = { ...initial, phase: "closed", closed_reason: "archived" } as const;
const base: Facts = { now: 100, debounce: 50, archivedStateType: "completed" };
const create = { ...initial, phase: "creating" } as const;
const cases: Array<[Rule, Mirror | undefined, Partial<Facts>, Phase, string[]]> = [
  ["R-1", undefined, { brief: "hello", newMirror: create }, "creating", ["CreateIssue"]],
  ["R-2", undefined, { permitPlaceholder: true, newMirror: create }, "creating", ["CreateIssue"]],
  ["R-2a", initial, { brief: "first" }, "working", ["SyncDescription"]],
  ["R-3", create, { identifier: "GH-1", stateId: "started" }, "working", ["Bind"]],
  ["R-4", create, { status: "idle", newIdle: true }, "creating", ["ScheduleCheck"]],
  ["R-5", waiting, { requests: "empty" }, "working", ["RemoveWaitingLabel"]],
  ["R-5a", { ...initial, last_idle_at: 20 }, { status: "active" }, "working", []],
  ["R-6", initial, { newIdle: true }, "working", ["ScheduleCheck"]],
  ["R-7", { ...initial, last_idle_at: 50 }, { activeWork: 0, status: "idle" }, "waiting", ["AddWaitingLabel","PostComment"]],
  ["R-7a", waiting, { requests: "empty", status: "idle", activeWork: 1 }, "working", ["RemoveWaitingLabel"]],
  ["R-8", waiting, { interaction: question }, "waiting", ["PostComment"]],
  ["R-8a", { ...waiting, waiting_reason: "interaction" }, { requests: "empty" }, "working", ["RemoveWaitingLabel"]],
  ["R-9", initial, {}, "waiting", ["AddWaitingLabel","PostComment"]],
  ["R-10", initial, {}, "closed", ["RemoveWaitingLabel","SetState","PostComment"]],
  ["R-11", closed, {}, "closed", ["RemoveWaitingLabel","SetState","PostComment"]],
  ["R-12", closed, {}, "working", ["SetState","PostComment"]],
  ["R-13", initial, { title: "title" }, "working", ["SyncTitle"]],
  ["R-14", closed, {}, "closed", ["RejectClosed"]],
  ["R-15", initial, { stateId: "other" }, "working", ["Warn"]],
  ["R-16", initial, {}, "orphaned", ["Warn"]],
  ["R-17", initial, {}, "unlinked", ["SupersedePending","RemoveWaitingLabel","Unbind"]],
  ["R-18", undefined, { newMirror: initial }, "working", ["Bind"]],
  ["R-19", waiting, { role: "ineligible" }, "waiting", ["Warn"]],
];

for (const [rule, input, patch, phase, actions] of cases) test(`T2 ${rule}`, () => {
  const before = structuredClone(input);
  const output = decide(input, rule, { ...base, ...patch });
  assert.equal(output.next?.phase, phase);
  assert.deepEqual(output.actions.map(action => action.kind), actions);
  assert.deepEqual(input, before);
});

test("T2 R-7 requires a current idle period, a known zero workload and elapsed delay", () => {
  const idle = { ...initial, last_idle_at: 51 };
  for (const patch of [{ activeWork: 1 }, { activeWork: undefined }, { now: 99 }, { status: "active" }]) {
    assert.equal(decide(idle, "R-7", { ...base, now: 110, status: "idle", activeWork: 0, ...patch }).next?.phase, "working");
  }
});

test("T2 R-7a and R-8a require reliable recovery evidence", () => {
  const failed = { ...waiting, waiting_reason: "failed", failed_turn_seq: 3 } as const;
  const facts = { ...base, requests: "empty", status: "idle" } as const;
  for (const [seq, success, phase] of [[3, true, "waiting"], [4, false, "waiting"], [4, true, "working"]] as const) {
    assert.equal(decide(failed, "R-7a", { ...facts, turn: { seq, success, at: 10 } }).next?.phase, phase);
  }
  assert.equal(decide({ ...waiting, waiting_reason: "interaction" }, "R-8a", { ...base, requests: "unknown" }).next?.phase, "waiting");
  assert.ok(!decide({ ...initial, state_managed: 0 }, "R-10", base).actions.some(action => action.kind === "SetState"));
});
