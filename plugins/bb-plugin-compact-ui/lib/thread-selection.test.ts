import { describe, expect, it, vi } from "vitest";
import { ThreadSelection } from "./thread-selection";

interface TestThread {
  readonly id: string;
  readonly projectId: string;
  readonly isUnread: boolean;
}

function makeFixture(): {
  selection: ThreadSelection<TestThread>;
  threads: TestThread[];
  order: string[];
  byId: Map<string, TestThread>;
} {
  const threads: TestThread[] = [
    { id: "t-1", projectId: "p-1", isUnread: false },
    { id: "t-2", projectId: "p-1", isUnread: false },
    { id: "t-3", projectId: "p-1", isUnread: false },
    { id: "t-4", projectId: "p-2", isUnread: false },
    { id: "t-5", projectId: "p-2", isUnread: false },
  ];
  const order = threads.map((t) => t.id);
  const byId = new Map(threads.map((t) => [t.id, t]));
  const selection = new ThreadSelection<TestThread>();
  selection.setListedThreads(byId, order);
  return { selection, threads, order, byId };
}

const PLAIN = { shiftKey: false, metaKey: false, ctrlKey: false } as const;
const SHIFT = { shiftKey: true, metaKey: false, ctrlKey: false } as const;
const SHIFT_CMD = { shiftKey: true, metaKey: true, ctrlKey: false } as const;
const SHIFT_CTRL = { shiftKey: true, metaKey: false, ctrlKey: true } as const;

describe("ThreadSelection (PLUG-627 matrix A)", () => {
  it("A1: plain click sets anchor and Shift+click selects across project boundary", () => {
    const { selection } = makeFixture();
    expect(selection.handleClick("t-2", PLAIN)).toBe(false);
    expect(selection.getAnchor()).toBe("t-2");
    expect(selection.getSelectedIds()).toEqual([]);

    expect(selection.handleClick("t-4", SHIFT)).toBe(true);
    expect(selection.getSelectedIds()).toEqual(["t-2", "t-3", "t-4"]);
    expect(selection.getSelectedThreads().map((t) => t.id)).toEqual([
      "t-2",
      "t-3",
      "t-4",
    ]);
  });

  it("A2: subsequent Shift+clicks shrink/flip range while preserving anchor", () => {
    const { selection } = makeFixture();
    selection.handleClick("t-2", PLAIN);
    selection.handleClick("t-4", SHIFT);
    expect(selection.getSelectedIds()).toEqual(["t-2", "t-3", "t-4"]);

    selection.handleClick("t-3", SHIFT);
    expect(selection.getSelectedIds()).toEqual(["t-2", "t-3"]);
    expect(selection.getAnchor()).toBe("t-2");

    selection.handleClick("t-1", SHIFT);
    expect(selection.getSelectedIds()).toEqual(["t-1", "t-2"]);
    expect(selection.getAnchor()).toBe("t-2");
  });

  it("A3: without anchor, Shift+click anchors at visible active thread or falls back to clicked row", () => {
    const { selection } = makeFixture();
    selection.setActiveThreadId("t-3");
    expect(selection.handleClick("t-1", SHIFT)).toBe(true);
    expect(selection.getSelectedIds()).toEqual(["t-1", "t-2", "t-3"]);
    expect(selection.getAnchor()).toBe("t-3");

    const hiddenActive = makeFixture().selection;
    hiddenActive.setActiveThreadId("t-hidden");
    expect(hiddenActive.handleClick("t-1", SHIFT)).toBe(true);
    expect(hiddenActive.getSelectedIds()).toEqual(["t-1"]);
    expect(hiddenActive.getAnchor()).toBe("t-1");
  });

  it("A4: Shift+Cmd/Ctrl+click seeds active thread, toggles target in list order, and empties when clicking active alone", () => {
    const { selection: cmdSel } = makeFixture();
    cmdSel.setActiveThreadId("t-3");
    expect(cmdSel.handleClick("t-1", SHIFT_CMD)).toBe(true);
    expect(cmdSel.getSelectedIds()).toEqual(["t-1", "t-3"]);

    expect(cmdSel.handleClick("t-1", SHIFT_CMD)).toBe(true);
    expect(cmdSel.getSelectedIds()).toEqual(["t-3"]);

    const { selection: ctrlSel } = makeFixture();
    ctrlSel.setActiveThreadId("t-3");
    expect(ctrlSel.handleClick("t-1", SHIFT_CTRL)).toBe(true);
    expect(ctrlSel.getSelectedIds()).toEqual(["t-1", "t-3"]);
    expect(ctrlSel.handleClick("t-1", SHIFT_CTRL)).toBe(true);
    expect(ctrlSel.getSelectedIds()).toEqual(["t-3"]);

    const { selection: activeToggle } = makeFixture();
    activeToggle.setActiveThreadId("t-3");
    expect(activeToggle.handleClick("t-3", SHIFT_CMD)).toBe(true);
    expect(activeToggle.getSelectedIds()).toEqual([]);
  });

  it("A5: pruning removed thread removes it from selected and clears anchor if anchor disappeared", () => {
    const { selection, threads } = makeFixture();
    selection.handleClick("t-2", PLAIN);
    selection.handleClick("t-3", SHIFT);
    selection.handleClick("t-1", SHIFT);
    // Select t-1..t-3 with anchor t-2
    selection.clear();
    selection.handleClick("t-1", PLAIN);
    selection.handleClick("t-3", SHIFT);
    // Make t-2 the anchor while keeping t-1..t-3 selected
    selection.handleClick("t-2", SHIFT_CMD); // removes t-2, anchor = t-2
    selection.handleClick("t-2", SHIFT_CMD); // re-adds t-2, anchor = t-2
    expect(selection.getSelectedIds()).toEqual(["t-1", "t-2", "t-3"]);
    expect(selection.getAnchor()).toBe("t-2");

    const remaining = threads.filter((t) => t.id !== "t-2");
    selection.setListedThreads(
      new Map(remaining.map((t) => [t.id, t])),
      remaining.map((t) => t.id),
    );
    expect(selection.getSelectedIds()).toEqual(["t-1", "t-3"]);
    expect(selection.getSelectedThreads().map((t) => t.id)).toEqual([
      "t-1",
      "t-3",
    ]);
    expect(selection.getAnchor()).toBeNull();
  });

  it("A6: notifies subscribers and updates selectedThreads when thread object changes with same IDs", () => {
    const { selection, threads, order } = makeFixture();
    selection.handleClick("t-1", PLAIN);
    selection.handleClick("t-3", SHIFT);

    const listener = vi.fn();
    selection.subscribe(listener);

    const updatedT1: TestThread = {
      ...threads[0]!,
      isUnread: true,
    };
    const nextThreads = [updatedT1, ...threads.slice(1)];
    selection.setListedThreads(
      new Map(nextThreads.map((t) => [t.id, t])),
      order,
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(selection.getSelectedThreads()[0]).toBe(updatedT1);
    expect(selection.getSelectedThreads()[0]?.isUnread).toBe(true);
  });

  it("A7: plain click while selected clears selection, updates anchor, and returns false", () => {
    const { selection } = makeFixture();
    selection.handleClick("t-1", PLAIN);
    selection.handleClick("t-3", SHIFT);
    expect(selection.getSelectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    expect(selection.handleClick("t-5", PLAIN)).toBe(false);
    expect(selection.getSelectedIds()).toEqual([]);
    expect(selection.hasSelection()).toBe(false);
    expect(selection.getAnchor()).toBe("t-5");
  });

  it("A8: consecutive snapshot reads return stable references when unchanged", () => {
    const { selection, byId, order } = makeFixture();
    selection.handleClick("t-1", PLAIN);
    selection.handleClick("t-3", SHIFT);

    const ids1 = selection.getSelectedIds();
    const ids2 = selection.getSelectedIds();
    const threads1 = selection.getSelectedThreads();
    const threads2 = selection.getSelectedThreads();
    expect(ids1).toBe(ids2);
    expect(threads1).toBe(threads2);

    const listener = vi.fn();
    selection.subscribe(listener);
    selection.setListedThreads(byId, order);
    expect(listener).not.toHaveBeenCalled();
    expect(selection.getSelectedIds()).toBe(ids1);
    expect(selection.getSelectedThreads()).toBe(threads1);
  });
});
