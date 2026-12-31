import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isFollowUpComposerFocused,
  resolveComposerTarget,
  type ScopedComposerLike,
} from "../src/ui/composerTarget.js";

function threadComposer(threadId: string, key = `thread:${threadId}`): ScopedComposerLike {
  return {
    key,
    scope: { kind: "thread", threadId },
  };
}

function queuedComposer(
  threadId: string,
  queuedMessageId: string,
  key = `queued:${threadId}:${queuedMessageId}`,
): ScopedComposerLike {
  return {
    key,
    scope: { kind: "queued-message", threadId, queuedMessageId },
  };
}

function newThreadComposer(key = "new-thread:1"): ScopedComposerLike {
  return {
    key,
    scope: { kind: "new-thread", projectId: "proj_1" },
  };
}

function fakeElement(matchedSelectors: readonly string[]) {
  return {
    closest(selector: string) {
      return matchedSelectors.includes(selector) ? {} : null;
    },
  };
}

describe("composerTarget (§3.1, PLUG-645 Q1–Q5)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Q1: prefers open queued-message over thread when followUpFocused is omitted or false", () => {
    const thread1 = threadComposer("thr_1");
    const queued1 = queuedComposer("thr_1", "qm_1");
    const list = [thread1, queued1];

    expect(resolveComposerTarget(list)).toBe(queued1);
    expect(resolveComposerTarget(list, { followUpFocused: false })).toBe(queued1);
    expect(resolveComposerTarget(list, { activeThreadId: "thr_1", followUpFocused: false })).toBe(
      queued1,
    );
  });

  it("Q2: picks the newest (last) queued-message when multiple are present", () => {
    const thread1 = threadComposer("thr_1");
    const queued1 = queuedComposer("thr_1", "qm_1");
    const queued2 = queuedComposer("thr_1", "qm_2");
    const list = [thread1, queued1, queued2];

    expect(resolveComposerTarget(list)).toBe(queued2);
    expect(resolveComposerTarget(list, { activeThreadId: "thr_1" })).toBe(queued2);
  });

  it("Q3a: picks thread when followUpFocused is true even with open queued-message", () => {
    const thread1 = threadComposer("thr_1");
    const queued1 = queuedComposer("thr_1", "qm_1");
    const list = [thread1, queued1];

    expect(resolveComposerTarget(list, { followUpFocused: true })).toBe(thread1);
    expect(resolveComposerTarget(list, { activeThreadId: "thr_1", followUpFocused: true })).toBe(
      thread1,
    );
  });

  it("Q3b: isFollowUpComposerFocused checks follow-up anchor, excludes inline editor, and handles missing DOM safely", () => {
    // Элемент внутри [data-follow-up-composer-anchor] → true.
    expect(
      isFollowUpComposerFocused({
        activeElement: fakeElement(["[data-follow-up-composer-anchor]"]),
      }),
    ).toBe(true);

    // Элемент внутри [data-queued-message-inline-editor] → false.
    expect(
      isFollowUpComposerFocused({
        activeElement: fakeElement(["[data-queued-message-inline-editor]"]),
      }),
    ).toBe(false);

    // Элемент внутри обоих сразу → false.
    expect(
      isFollowUpComposerFocused({
        activeElement: fakeElement([
          "[data-follow-up-composer-anchor]",
          "[data-queued-message-inline-editor]",
        ]),
      }),
    ).toBe(false);

    // body (вне обоих контейнеров) → false.
    expect(isFollowUpComposerFocused({ activeElement: fakeElement([]) })).toBe(false);

    // activeElement: null → false.
    expect(isFollowUpComposerFocused({ activeElement: null })).toBe(false);

    // Элемент без closest → false, без исключений.
    expect(isFollowUpComposerFocused({ activeElement: {} })).toBe(false);

    // Явный null документа → false.
    expect(isFollowUpComposerFocused(null)).toBe(false);

    // Вызов без аргумента, когда глобального document нет → false, без исключений.
    vi.stubGlobal("document", undefined);
    expect(isFollowUpComposerFocused()).toBe(false);
  });

  it("Q4a: split-view picks queued-message or thread strictly within activeThreadId", () => {
    const leftThread = threadComposer("thr_left");
    const rightThread = threadComposer("thr_right");
    const rightQueued = queuedComposer("thr_right", "qm_1");
    const list = [leftThread, rightThread, rightQueued];

    expect(resolveComposerTarget(list, { activeThreadId: "thr_left" })).toBe(leftThread);
    expect(resolveComposerTarget(list, { activeThreadId: "thr_right" })).toBe(rightQueued);
  });

  it("Q4b: split-view without queued-message picks active thread regardless of followUpFocused", () => {
    const leftThread = threadComposer("thr_left");
    const rightThread = threadComposer("thr_right");
    const list = [leftThread, rightThread];

    expect(
      resolveComposerTarget(list, { activeThreadId: "thr_right", followUpFocused: false }),
    ).toBe(rightThread);
    expect(
      resolveComposerTarget(list, { activeThreadId: "thr_right", followUpFocused: true }),
    ).toBe(rightThread);
  });

  it("Q4c: falls back to full list when activeThreadId is null, empty, or not present", () => {
    const thread1 = threadComposer("thr_1");
    const queued1 = queuedComposer("thr_1", "qm_1");
    const list = [thread1, queued1];

    expect(resolveComposerTarget(list, { activeThreadId: null })).toBe(queued1);
    expect(resolveComposerTarget(list, { activeThreadId: "" })).toBe(queued1);
    expect(resolveComposerTarget(list, { activeThreadId: "thr_2" })).toBe(queued1);
  });

  it("Q5: falls back to new-thread composer and returns null for empty list", () => {
    const fresh = newThreadComposer();
    expect(resolveComposerTarget([fresh])).toBe(fresh);
    expect(resolveComposerTarget([fresh], { activeThreadId: "thr_1" })).toBe(fresh);
    expect(resolveComposerTarget([])).toBeNull();
  });
});
