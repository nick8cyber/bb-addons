// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
const testViewport = vi.hoisted(() => ({ compact: false }));
vi.mock("./components/ui/hooks/use-compact-viewport.js", () => ({ useIsCompactViewport: () => testViewport.compact }));
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  PluginSidebarProject,
  PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";

let appPromise: ReturnType<typeof loadPluginApp>;
beforeAll(async () => {
  appPromise = loadPluginApp(() => import("./app"));
  await appPromise;
}, 60_000);

afterEach(() => {
  testViewport.compact = false;
  cleanup();
});

function makeThread(
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  return {
    id: overrides.id ?? "thread-1",
    projectId: overrides.projectId ?? "proj-1",
    title: overrides.title !== undefined ? overrides.title : "Thread 1",
    titleFallback:
      overrides.titleFallback !== undefined ? overrides.titleFallback : null,
    parentThreadId:
      overrides.parentThreadId !== undefined ? overrides.parentThreadId : null,
    sectionId: overrides.sectionId !== undefined ? overrides.sectionId : null,
    originKind:
      overrides.originKind !== undefined ? overrides.originKind : null,
    originPluginId:
      overrides.originPluginId !== undefined ? overrides.originPluginId : null,
    providerId: overrides.providerId ?? "provider-1",
    hasPendingInteraction: overrides.hasPendingInteraction ?? false,
    activity: overrides.activity ?? { kind: "idle" },
    indicator: overrides.indicator ?? "none",
    indicatorLabel:
      overrides.indicatorLabel !== undefined ? overrides.indicatorLabel : null,
    isUnread: overrides.isUnread ?? false,
    isPinned: overrides.isPinned ?? false,
    isArchived: overrides.isArchived ?? false,
    environment:
      overrides.environment !== undefined ? overrides.environment : null,
    host: overrides.host !== undefined ? overrides.host : null,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2000,
    lastReadAt:
      overrides.lastReadAt !== undefined ? overrides.lastReadAt : null,
    latestAttentionAt: overrides.latestAttentionAt ?? 2000,
    ...overrides,
  };
}

function makeProject(
  overrides: Partial<PluginSidebarProject> = {},
): PluginSidebarProject {
  return {
    id: overrides.id ?? "proj-1",
    name: overrides.name ?? "Project One",
    isPersonal: overrides.isPersonal ?? false,
    ...overrides,
  };
}


describe("persistent row controls", () => {
  const oldClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  afterEach(() => {
    if (oldClipboard) Object.defineProperty(navigator, "clipboard", oldClipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
    vi.restoreAllMocks();
  });
  async function rowFixture(compact = false, personal = false) {
    testViewport.compact = compact;
    const app = await appPromise;
    const onNavigate = vi.fn();
    const slot = renderSlot(app.threadLists[0]!, {
      activeThreadId: null, activeProjectId: null, isCompactViewport: compact,
      onNavigate, searchQuery: "", Original: () => <div>native</div>,
    }, {
      settings: { visibleThreads: 3, keepAttention: false },
      sidebarThreads: { status: "ready", threads: [makeThread()], projects: [makeProject({isPersonal: personal})] },
    });
    return {slot, onNavigate, row: slot.container.querySelector('a[data-sidebar-thread-id="thread-1"]')!};
  }
  it.each([false, true])("renders Copy -> More without a quick archive (compact=%s)", async compact => {
    const {row} = await rowFixture(compact);
    const buttons = [...row.querySelectorAll<HTMLButtonElement>("button[data-bb-sidebar-row-action]")];
    expect(buttons.map(b=>b.dataset.bbSidebarRowAction)).toEqual(["copy","menu"]);
    for (const b of buttons) {
      expect(b.className).toContain("opacity-100");
      expect(b.className).not.toContain("opacity-0");
      expect(b.className).toContain(compact ? "size-7" : "size-6");
    }
  });
  it.each([false, true])("copies the canonical URL and never navigates (personal=%s)", async personal => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText}});
    const {slot,row,onNavigate} = await rowFixture(false,personal);
    fireEvent.click(row.querySelector('[data-bb-sidebar-row-action="copy"]')!);
    await waitFor(()=>expect(writeText).toHaveBeenCalledExactlyOnceWith(new URL(
      personal ? "/threads/thread-1" : "/projects/proj-1/threads/thread-1", window.location.origin).toString()));
    expect(onNavigate).not.toHaveBeenCalled();
    expect(slot.inspection.sidebarActionCalls).toEqual([]);
  });
  it.each(["missing","rejected"])("reports clipboard %s without navigating", async kind => {
    const error = vi.spyOn(toast,"error").mockReturnValue("test-toast");
    Object.defineProperty(navigator,"clipboard",{configurable:true,value:kind==="missing"?undefined:{writeText:vi.fn().mockRejectedValue(Error("denied"))}});
    const {row,onNavigate}=await rowFixture();
    fireEvent.click(row.querySelector('[data-bb-sidebar-row-action="copy"]')!);
    await waitFor(()=>expect(error).toHaveBeenCalledWith("Failed to copy thread link"));
    expect(onNavigate).not.toHaveBeenCalled();
  });
  it("keeps archive in More on the host action without navigation", async () => {
    const {slot,row,onNavigate}=await rowFixture();
    expect(row.querySelector('[data-bb-sidebar-row-action="archive"]')).toBeNull();
    fireEvent.pointerDown(row.querySelector('[data-bb-sidebar-row-action="menu"]')!,{button:0,ctrlKey:false,pointerType:"mouse"});
    expect(await slot.findByText("Copy thread link")).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", {name: "Archive"}));
    expect(slot.inspection.sidebarActionCalls).toContainEqual({method:"archive",threadId:"thread-1"});
    expect(onNavigate).not.toHaveBeenCalled();
  });
  it("hides controls during inline rename", async () => {
    const {row}=await rowFixture();
    fireEvent.doubleClick(row.querySelector("span.min-w-0")!);
    expect(row.querySelectorAll("[data-bb-sidebar-row-action]")).toHaveLength(0);
  });
  it("opens compact More on click without cancelling its trigger or navigating", async () => {
    const {row,onNavigate}=await rowFixture(true);
    fireEvent.click(row.querySelector('[data-bb-sidebar-row-action="menu"]')!);
    expect(await screen.findByRole("menuitem",{name:"Copy thread link"})).toBeTruthy();
    expect(onNavigate).not.toHaveBeenCalled();
  });
  it("does not hijack Enter from nested buttons into opening the thread", async () => {
    const {slot,row,onNavigate}=await rowFixture();
    for(const action of ["copy"]) {
      expect(fireEvent.keyDown(row.querySelector(`[data-bb-sidebar-row-action="${action}"]`)!,{key:"Enter"})).toBe(true);
    }
    fireEvent.keyDown(row.querySelector('[data-bb-sidebar-row-action="menu"]')!,{key:"Enter"});
    expect(await screen.findByRole("menuitem",{name:"Copy thread link"})).toBeTruthy();
    expect(slot.inspection.sidebarActionCalls).toEqual([]);
    expect(onNavigate).not.toHaveBeenCalled();
  });
  it("still opens a thread when Enter is pressed on the row itself", async () => {
    const {slot,row,onNavigate}=await rowFixture();
    fireEvent.keyDown(row,{key:"Enter"});
    expect(slot.inspection.sidebarActionCalls).toContainEqual({method:"open",threadId:"thread-1"});
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });
});

describe("bb-plugin-compact-ui frontend tests", () => {
  it("does not crash without Original on current BB and offers native fallback", async () => {
    const app = await appPromise;
    const registration = app.threadLists[0]!;
    const Component = registration.component;
    let called = false;
    const slot = renderSlot({ ...registration, component: props => <Component {...props} Original={undefined as never} /> }, {
      activeThreadId: null, activeProjectId: null, isCompactViewport: false,
      onNavigate: () => {}, searchQuery: "", Original: () => <div>old host</div>,
    }, {
      settings: { useCollapsedList: false },
      sidebarThreads: { status: "error", projects: [], threads: [] },
      rpc: { show_native_list: () => { called = true; return { ok: true }; } },
    });
    fireEvent.click(await slot.findByText("Показать штатный список BB"));
    expect(called).toBe(true);
    slot.lifecycle.unmount();
  });
  it.each([false, true])("renders unreadFirst=%s through plugin settings", async (unreadFirst) => {
    const app = await appPromise;
    const slot = renderSlot(app.threadLists[0]!, {
      activeThreadId: null, activeProjectId: null, isCompactViewport: false,
      onNavigate: () => {}, searchQuery: "", Original: () => <div>bb list</div>,
    }, {
      settings: { unreadFirst, visibleThreads: 1, keepAttention: false },
      sidebarThreads: {
        status: "ready", projects: [makeProject()],
        threads: [
          makeThread({ id: "read", title: "Read thread", updatedAt: 10000, latestAttentionAt: 10000 }),
          makeThread({ id: "unread", title: "Unread thread", isUnread: true, updatedAt: 1, latestAttentionAt: 1 }),
        ],
      },
    });
    const rowIds = () => Array.from(slot.container.querySelectorAll("a[data-sidebar-thread-id]"))
      .map((row) => row.getAttribute("data-sidebar-thread-id"));
    expect(rowIds()).toEqual(unreadFirst ? ["unread"] : ["read"]);
    fireEvent.click(slot.getByText("Ещё 1"));
    expect(rowIds()).toEqual(unreadFirst ? ["unread", "read"] : ["read", "unread"]);
  });

  it("renders 5 threads and 'Ещё 3' when there are 8 threads and visibleThreads is 5", async () => {
    const app = await appPromise;
    const threads = Array.from({ length: 8 }, (_, i) =>
      makeThread({
        id: `t-${i + 1}`,
        title: `Thread ${i + 1}`,
        projectId: "proj-1",
      }),
    );
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 5, keepAttention: true },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    for (let i = 1; i <= 5; i++) {
      expect(slot.queryByText(`Thread ${i}`)).toBeTruthy();
    }
    for (let i = 6; i <= 8; i++) {
      expect(slot.queryByText(`Thread ${i}`)).toBeNull();
    }

    expect(slot.queryByText("Ещё 3")).toBeTruthy();
  });

  it("expands to show all 8 threads on 'Show more' click, changes to 'Show less', and collapses on second click", async () => {
    const app = await appPromise;
    const threads = Array.from({ length: 8 }, (_, i) =>
      makeThread({
        id: `t-${i + 1}`,
        title: `Thread ${i + 1}`,
        projectId: "proj-1",
      }),
    );
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 5, keepAttention: true },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    const showMoreButton = slot.getByRole("button", {
      name: /Ещё 3/,
    });
    fireEvent.click(showMoreButton);

    for (let i = 1; i <= 8; i++) {
      expect(slot.queryByText(`Thread ${i}`)).toBeTruthy();
    }

    const showLessButton = slot.getByRole("button", { name: /Меньше/ });
    expect(showLessButton).toBeTruthy();

    fireEvent.click(showLessButton);

    for (let i = 1; i <= 5; i++) {
      expect(slot.queryByText(`Thread ${i}`)).toBeTruthy();
    }
    for (let i = 6; i <= 8; i++) {
      expect(slot.queryByText(`Thread ${i}`)).toBeNull();
    }
    expect(slot.queryByText("Ещё 3")).toBeTruthy();
  });

  it("records { method: 'open', threadId: id } on thread row click", async () => {
    const app = await appPromise;
    const threads = [
      makeThread({ id: "t-1", title: "Thread 1", projectId: "proj-1" }),
    ];
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    let navigated = false;
    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {
          navigated = true;
        },
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 5, keepAttention: true },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    const row = slot.container.querySelector('a[data-sidebar-thread-id="t-1"]');
    expect(row).toBeTruthy();
    fireEvent.click(row!);

    expect(slot.inspection.sidebarActionCalls).toContainEqual({
      method: "open",
      threadId: "t-1",
    });
    expect(navigated).toBe(true);
  });

  it("calls setPinned with { method: 'setPinned', threadId, pinned: true } on Pin menu item", async () => {
    const app = await appPromise;
    const threads = [
      makeThread({
        id: "t-1",
        title: "Thread 1",
        projectId: "proj-1",
        isPinned: false,
      }),
    ];
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 5, keepAttention: true },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    const row = slot.container.querySelector('a[data-sidebar-thread-id="t-1"]');
    expect(row).toBeTruthy();

    fireEvent.contextMenu(row!);

    const pinItem = screen.getByRole("menuitem", { name: "Pin" });
    expect(pinItem).toBeTruthy();
    fireEvent.click(pinItem);

    expect(slot.inspection.sidebarActionCalls).toContainEqual({
      method: "setPinned",
      threadId: "t-1",
      pinned: true,
    });
  });

  it("shows loading placeholder on status loading, and renders Original on status error", async () => {
    const app = await appPromise;

    const loadingSlot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        sidebarThreads: { status: "loading" },
      },
    );

    expect(loadingSlot.getByRole("status")).toBeTruthy();
    expect(loadingSlot.getByText("Loading threads…")).toBeTruthy();

    const errorSlot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        sidebarThreads: { status: "error" },
      },
    );

    expect(errorSlot.getByText("bb list")).toBeTruthy();
  });

  it("shows all threads and no 'Show more' button when visibleThreads is 0", async () => {
    const app = await appPromise;
    const threads = Array.from({ length: 8 }, (_, i) =>
      makeThread({
        id: `t-${i + 1}`,
        title: `Thread ${i + 1}`,
        projectId: "proj-1",
      }),
    );
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 0, keepAttention: true },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    for (let i = 1; i <= 8; i++) {
      expect(slot.queryByText(`Thread ${i}`)).toBeTruthy();
    }
    expect(
      slot.queryByRole("button", { name: /Ещё/ }),
    ).toBeNull();
    expect(
      slot.queryByRole("button", { name: /Меньше/ }),
    ).toBeNull();
  });

  it("supports inline rename on double click: Enter saves, Escape cancels", async () => {
    const app = await appPromise;
    const threads = [
      makeThread({ id: "t-1", title: "Original Title", projectId: "proj-1" }),
    ];
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 5, keepAttention: true },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    const titleSpan = slot.getByText("Original Title");
    fireEvent.doubleClick(titleSpan);

    const input = slot.getByDisplayValue("Original Title");
    expect(input).toBeTruthy();

    fireEvent.change(input, { target: { value: "New Renamed Title" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(slot.inspection.sidebarActionCalls).toContainEqual({
      method: "rename",
      threadId: "t-1",
      title: "New Renamed Title",
    });
  });

  it("renders bb's own list when useCollapsedList is turned off", async () => {
    const app = await appPromise;
    const threads = Array.from({ length: 8 }, (_, i) =>
      makeThread({
        id: `t-${i + 1}`,
        title: `Thread ${i + 1}`,
        projectId: "proj-1",
      }),
    );
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { useCollapsedList: false, visibleThreads: 5 },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    expect(slot.queryByText("bb list")).toBeTruthy();
    expect(slot.queryByText("Thread 1")).toBeNull();
    expect(slot.queryByText("Ещё 3")).toBeNull();
  });

  it("hides the branch name and the project chat count unless their settings are on", async () => {
    const app = await appPromise;
    const threads = [
      makeThread({
        id: "t-1",
        title: "Thread 1",
        projectId: "proj-1",
        environment: {
          id: "env-1",
          name: "Worktree",
          branchName: "feature/collapse",
          workspaceDisplayKind: "managed-worktree",
        },
      }),
    ];
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];
    const props = {
      activeThreadId: null,
      activeProjectId: null,
      isCompactViewport: false,
      onNavigate: () => {},
      searchQuery: "",
      Original: () => <div>bb list</div>,
    };

    const off = renderSlot(app.threadLists[0]!, props, {
      settings: { visibleThreads: 5 },
      sidebarThreads: { status: "ready", threads, projects },
    });
    expect(off.queryByText("Thread 1")).toBeTruthy();
    expect(off.queryByText("feature/collapse")).toBeNull();
    expect(off.queryByText("1")).toBeNull();
    off.lifecycle.unmount();

    const on = renderSlot(app.threadLists[0]!, props, {
      settings: {
        visibleThreads: 5,
        showBranchName: true,
        showThreadCount: true,
      },
      sidebarThreads: { status: "ready", threads, projects },
    });
    expect(on.queryByText("feature/collapse")).toBeTruthy();
    expect(on.queryByText("1")).toBeTruthy();
  });

  it("does not expose an accidental archive button on the row", async () => {
    const app = await appPromise;
    const threads = [
      makeThread({ id: "t-1", title: "Thread 1", projectId: "proj-1" }),
    ];
    const projects = [makeProject({ id: "proj-1", name: "Project One" })];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: { visibleThreads: 5 },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    expect(slot.queryByLabelText("Archive Thread 1")).toBeNull();
    expect(slot.inspection.sidebarActionCalls).toEqual([]);
  });

  it("reorders projects by dragging their headers", async () => {
    const app = await appPromise;
    const threads = [
      makeThread({ id: "t-1", title: "Thread 1", projectId: "proj-1" }),
      makeThread({ id: "t-2", title: "Thread 2", projectId: "proj-2" }),
    ];
    const projects = [
      makeProject({ id: "proj-1", name: "Project One" }),
      makeProject({ id: "proj-2", name: "Project Two" }),
    ];

    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        rpc: {
          reorder_project: () => ({ ok: true as const }),
          collapsed_projects_get: () => ({ ids: [] as string[] }),
        },
        settings: { visibleThreads: 5 },
        sidebarThreads: { status: "ready", threads, projects },
      },
    );

    const header = (name: string): HTMLElement => {
      const found = slot.getByText(name).closest("[draggable]");
      if (found === null) {
        throw new Error(`no draggable header for ${name}`);
      }
      return found as HTMLElement;
    };
    const dataTransfer = {
      effectAllowed: "",
      dropEffect: "",
      setData: () => {},
      getData: () => "proj-2",
    };

    fireEvent.dragStart(header("Project Two"), { dataTransfer });
    fireEvent.dragOver(header("Project One"), { dataTransfer });
    fireEvent.drop(header("Project One"), { dataTransfer });

    expect(slot.inspection.rpcCalls).toEqual([
      { method: "collapsed_projects_get", input: {} },
      {
        method: "reorder_project",
        input: {
          projectId: "proj-2",
          previousProjectId: null,
          nextProjectId: "proj-1",
        },
      },
    ]);
  });
});

describe("цвет точки статуса треда (§3.7)", () => {
  const DONE_LABEL = "Готово, не прочитано";

  async function renderDot(overrides: Partial<PluginSidebarThread>) {
    const app = await appPromise;
    const thread = makeThread({
      id: "t1",
      title: "One",
      indicatorLabel: DONE_LABEL,
      ...overrides,
    });
    const slot = renderSlot(
      app.threadLists[0]!,
      {
        activeThreadId: null,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: () => {},
        searchQuery: "",
        Original: () => <div>bb list</div>,
      },
      {
        settings: {},
        sidebarThreads: {
          status: "ready",
          threads: [thread],
          projects: [makeProject()],
        },
      },
    );
    const dot = slot.container.querySelector('[role="img"][aria-label]');
    const result = {
      classes: dot?.className ?? null,
      unmount: () => slot.lifecycle.unmount(),
    };
    return result;
  }

  it("unread-success рисует зелёную точку из темового токена success", async () => {
    const { classes, unmount } = await renderDot({ indicator: "unread-success" });
    expect(classes).toContain("bg-success");
    expect(classes).not.toContain("bg-muted-foreground/60");
    unmount();
  });

  const neutralIndicators = [
    "runtime",
    "background-agent",
    "background-command",
    "workflow",
    "working-draft",
  ];
  for (const indicator of neutralIndicators) {
    it(`${indicator} остаётся нейтральным, без зелёного`, async () => {
      const { classes, unmount } = await renderDot({ indicator });
      expect(classes).toContain("bg-muted-foreground/60");
      expect(classes).not.toContain("bg-success");
      unmount();
    });
  }

  it("none без непрочитанного не рисует точку", async () => {
    const { classes, unmount } = await renderDot({ indicator: "none", isUnread: false });
    expect(classes).toBeNull();
    unmount();
  });

  it("isUnread при рабочем indicator не делает точку зелёной", async () => {
    const { classes, unmount } = await renderDot({ indicator: "runtime", isUnread: true });
    expect(classes).toContain("bg-muted-foreground/60");
    expect(classes).not.toContain("bg-success");
    unmount();
  });

  it("waiting-for-input остаётся attention-цветом ожидания", async () => {
    const { classes, unmount } = await renderDot({ indicator: "waiting-for-input" });
    expect(classes).toContain("bg-sidebar-primary");
    expect(classes).not.toContain("bg-success");
    unmount();
  });

  it("unread-error остаётся destructive", async () => {
    const { classes, unmount } = await renderDot({ indicator: "unread-error" });
    expect(classes).toContain("bg-destructive");
    expect(classes).not.toContain("bg-success");
    unmount();
  });

  it("неизвестное значение indicator не рисует точку", async () => {
    const { classes, unmount } = await renderDot({ indicator: "some-future-indicator" });
    expect(classes).toBeNull();
    unmount();
  });
});

describe("необязательная иконка звонка live-call", () => {
  const props = {
    activeThreadId: null, activeProjectId: null, isCompactViewport: false,
    onNavigate: () => {}, searchQuery: "", Original: () => <div>bb list</div>,
  };
  const env = { settings: {}, sidebarThreads: { status: "ready" as const, projects: [makeProject()], threads: [makeThread({ id: "t1", title: "One" })] } };

  it("без событий плагина звонка иконки нет", async () => {
    const app = await appPromise;
    const slot = renderSlot(app.threadLists[0]!, props, env);
    expect(slot.container.querySelector("[data-sidebar-live-call]")).toBeNull();
    slot.lifecycle.unmount();
  });

  it("проект из bb-live-call:projects получает телефон слева от «+»; клик шлёт bb-live-call:start-project", async () => {
    const app = await appPromise;
    let requested = false;
    const onReq = () => { requested = true; };
    window.addEventListener("bb-live-call:projects-request", onReq);
    const slot = renderSlot(app.threadLists[0]!, props, env);
    expect(requested).toBe(true);
    window.dispatchEvent(new CustomEvent("bb-live-call:projects", { detail: { projects: [{ projectId: "proj-1" }] } }));
    const phone = await waitFor(() => {
      const el = slot.container.querySelector('[data-sidebar-live-call="proj-1"]');
      if (!el) throw new Error("нет иконки");
      return el as HTMLButtonElement;
    });
    expect(phone.nextElementSibling?.getAttribute("aria-label")).toBe("New thread in Project One");
    let started: unknown = null;
    const onStart = (e: Event) => { started = (e as CustomEvent).detail; };
    window.addEventListener("bb-live-call:start-project", onStart);
    fireEvent.click(phone);
    expect(started).toEqual({ projectId: "proj-1" });
    window.dispatchEvent(new CustomEvent("bb-live-call:projects", { detail: { projects: [] } }));
    await waitFor(() => expect(slot.container.querySelector("[data-sidebar-live-call]")).toBeNull());
    window.removeEventListener("bb-live-call:start-project", onStart);
    window.removeEventListener("bb-live-call:projects-request", onReq);
    slot.lifecycle.unmount();
  });
});

describe("PLUG-627 multi-select, bulk actions, dragThreadIds (matrices B–E)", () => {
  const oldClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

  afterEach(() => {
    vi.restoreAllMocks();
    if (oldClipboard) Object.defineProperty(navigator, "clipboard", oldClipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  });

  type RuntimeApp = Record<string, (...args: any[]) => any>;
  function getRuntimeSdkApp(): RuntimeApp {
    return (
      globalThis as unknown as {
        __bbPluginRuntime: { pluginSdkApp: RuntimeApp };
      }
    ).__bbPluginRuntime.pluginSdkApp;
  }

  function makeMultiFixtureThreads(): PluginSidebarThread[] {
    return [
      makeThread({ id: "t-1", projectId: "p-1", title: "Thread 1", updatedAt: 5000, latestAttentionAt: 5000 }),
      makeThread({ id: "t-2", projectId: "p-1", title: "Thread 2", updatedAt: 4000, latestAttentionAt: 4000 }),
      makeThread({ id: "t-3", projectId: "p-1", title: "Thread 3", updatedAt: 3000, latestAttentionAt: 3000 }),
      makeThread({ id: "t-4", projectId: "p-2", title: "Thread 4", updatedAt: 2000, latestAttentionAt: 2000 }),
      makeThread({ id: "t-5", projectId: "p-2", title: "Thread 5", updatedAt: 1000, latestAttentionAt: 1000 }),
    ];
  }

  function makeMultiFixtureProjects(): PluginSidebarProject[] {
    return [
      makeProject({ id: "p-1", name: "Project 1", isPersonal: false }),
      makeProject({ id: "p-2", name: "Project 2", isPersonal: false }),
    ];
  }

  async function renderMultiList(opts?: {
    activeThreadId?: string | null;
    isCompactViewport?: boolean;
    threads?: PluginSidebarThread[];
    projects?: PluginSidebarProject[];
    visibleThreads?: number;
    threadActions?: Parameters<typeof renderSlot>[2] extends infer O
      ? O extends { threadActions?: infer T } ? T : never
      : never;
    threadBulkActions?: Parameters<typeof renderSlot>[2] extends infer O
      ? O extends { threadBulkActions?: infer T } ? T : never
      : never;
    sdk?: Parameters<typeof renderSlot>[2] extends infer O
      ? O extends { sdk?: infer T } ? T : never
      : never;
    experimental_copyToClipboard?: Parameters<typeof renderSlot>[2] extends infer O
      ? O extends { experimental_copyToClipboard?: infer T } ? T : never
      : never;
  }) {
    testViewport.compact = opts?.isCompactViewport ?? false;
    const app = await appPromise;
    const onNavigate = vi.fn();
    const registration = app.threadLists[0]!;
    const props = {
      activeThreadId: opts?.activeThreadId ?? null,
      activeProjectId: null,
      isCompactViewport: opts?.isCompactViewport ?? false,
      onNavigate,
      searchQuery: "",
      Original: () => <div>bb list</div>,
    };
    const slot = renderSlot(registration, props, {
      settings: { visibleThreads: opts?.visibleThreads ?? 10, keepAttention: false },
      sidebarThreads: {
        status: "ready",
        threads: opts?.threads ?? makeMultiFixtureThreads(),
        projects: opts?.projects ?? makeMultiFixtureProjects(),
      },
      threadActions: opts?.threadActions,
      threadBulkActions: opts?.threadBulkActions,
      sdk: opts?.sdk,
      experimental_copyToClipboard: opts?.experimental_copyToClipboard,
    });
    const row = (id: string) =>
      slot.container.querySelector<HTMLAnchorElement>(
        `a[data-sidebar-thread-id="${id}"]`,
      )!;
    const selectedIds = () =>
      Array.from(
        slot.container.querySelectorAll<HTMLAnchorElement>(
          'a[data-sidebar-thread-id][data-selected="true"]',
        ),
      ).map((el) => el.dataset.sidebarThreadId);
    return { slot, onNavigate, props, Component: registration.component, row, selectedIds };
  }

  it("B1: Shift+click and Shift+Cmd/Ctrl+click never open or navigate", async () => {
    const { slot, onNavigate, row, selectedIds } = await renderMultiList({
      activeThreadId: "t-2",
    });
    fireEvent.click(row("t-4"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-2", "t-3", "t-4"]);

    fireEvent.click(row("t-1"), { shiftKey: true, metaKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3", "t-4"]);

    fireEvent.click(row("t-5"), { shiftKey: true, ctrlKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3", "t-4", "t-5"]);

    expect(slot.inspection.sidebarActionCalls).toEqual([]);
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("B2: plain click and Cmd/Ctrl+click clear selection and open/split normally", async () => {
    const { slot, onNavigate, row, selectedIds } = await renderMultiList({
      activeThreadId: "t-1",
    });
    fireEvent.click(row("t-3"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    fireEvent.click(row("t-4"));
    expect(selectedIds()).toEqual([]);
    expect(slot.inspection.sidebarActionCalls).toContainEqual({
      method: "open",
      threadId: "t-4",
    });
    expect(onNavigate).toHaveBeenCalledTimes(1);

    fireEvent.click(row("t-2"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-2", "t-3", "t-4"]);

    fireEvent.click(row("t-5"), { metaKey: true });
    expect(selectedIds()).toEqual([]);
    expect(slot.inspection.sidebarActionCalls).toContainEqual({
      method: "open",
      threadId: "t-5",
      options: { split: true },
    });
  });

  it("B3: applies data-selected, aria-selected, ring-1 and removes bg-sidebar-accent from unselected active row", async () => {
    const { row } = await renderMultiList({ activeThreadId: "t-1" });
    expect(row("t-1").classList.contains("bg-sidebar-accent")).toBe(true);

    // Select t-2..t-3 without t-1
    fireEvent.click(row("t-2"), { shiftKey: true, metaKey: true }); // t-1, t-2
    fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true }); // t-1, t-2, t-3
    fireEvent.click(row("t-1"), { shiftKey: true, metaKey: true }); // t-2, t-3

    for (const id of ["t-2", "t-3"]) {
      const el = row(id);
      expect(el.getAttribute("data-selected")).toBe("true");
      expect(el.getAttribute("aria-selected")).toBe("true");
      expect(el.classList.contains("ring-1")).toBe(true);
      expect(el.classList.contains("bg-sidebar-accent")).toBe(true);
    }

    const active = row("t-1");
    expect(active.getAttribute("aria-current")).toBe("page");
    expect(active.getAttribute("data-selected")).toBeNull();
    expect(active.getAttribute("aria-selected")).toBeNull();
    expect(active.classList.contains("bg-sidebar-accent")).toBe(false);
    expect(active.classList.contains("font-medium")).toBe(true);
  });

  it("B4: folding project, clicking Less, and removing thread from data prune hidden threads from selection", async () => {
    // 1. Fold p-1
    const folded = await renderMultiList({ activeThreadId: "t-2" });
    fireEvent.click(folded.row("t-4"), { shiftKey: true });
    expect(folded.selectedIds()).toEqual(["t-2", "t-3", "t-4"]);
    fireEvent.click(folded.slot.getByRole("button", { name: "Collapse Project 1" }));
    expect(folded.selectedIds()).toEqual(["t-4"]);
    // Verify folded p-1 threads were actually pruned from selection state (not merely hidden in DOM)
    fireEvent.keyDown(folded.row("t-4"), { key: "c", code: "KeyC", metaKey: true });
    await waitFor(() =>
      expect(folded.slot.inspection.experimental_clipboardWrites).toHaveLength(1),
    );
    expect(folded.slot.inspection.experimental_clipboardWrites[0]?.text).toBe("@thread:t-4");
    // Expanding p-1 back must NOT resurrect pruned t-2, t-3
    fireEvent.click(folded.slot.getByRole("button", { name: "Expand Project 1" }));
    expect(folded.selectedIds()).toEqual(["t-4"]);
    // Fold again and Shift+click t-4: hidden active t-2 in folded p-1 must not anchor range
    fireEvent.click(folded.slot.getByRole("button", { name: "Collapse Project 1" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(folded.row("t-4"), { shiftKey: true });
    fireEvent.keyDown(folded.row("t-4"), { key: "c", code: "KeyC", metaKey: true });
    await waitFor(() =>
      expect(folded.slot.inspection.experimental_clipboardWrites).toHaveLength(2),
    );
    expect(folded.slot.inspection.experimental_clipboardWrites[1]?.text).toBe("@thread:t-4");
    folded.slot.lifecycle.unmount();

    // 2. Click "Меньше"
    const manyThreads = Array.from({ length: 6 }, (_, i) =>
      makeThread({
        id: `t-${i + 1}`,
        projectId: "p-1",
        title: `Thread ${i + 1}`,
        updatedAt: 10_000 - i,
        latestAttentionAt: 10_000 - i,
      }),
    );
    const paged = await renderMultiList({
      visibleThreads: 3,
      threads: manyThreads,
      projects: [makeProject({ id: "p-1", name: "Project 1" })],
    });
    fireEvent.click(paged.slot.getByRole("button", { name: /Ещё 3/ }));
    fireEvent.click(paged.row("t-1"), { shiftKey: true });
    fireEvent.click(paged.row("t-6"), { shiftKey: true });
    expect(paged.selectedIds()).toEqual(["t-1", "t-2", "t-3", "t-4", "t-5", "t-6"]);
    // Click "Меньше" via click without pointerdown (pointerdown on external clears selection; test pruning on budget shrink directly)
    fireEvent.click(paged.slot.getByRole("button", { name: /Меньше/ }));
    expect(paged.selectedIds()).toEqual(["t-1", "t-2", "t-3"]);
    paged.slot.lifecycle.unmount();

    // 3. Thread disappears from sidebarThreads data
    const liveThreads = makeMultiFixtureThreads();
    let currentState = {
      status: "ready" as const,
      threads: liveThreads,
      projects: makeMultiFixtureProjects(),
    };
    const runtime = getRuntimeSdkApp();
    const spy = vi
      .spyOn(runtime, "experimental_useSidebarThreads")
      .mockImplementation(() => currentState);
    const dynamic = await renderMultiList({ activeThreadId: "t-1" });
    fireEvent.click(dynamic.row("t-3"), { shiftKey: true });
    expect(dynamic.selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    currentState = {
      ...currentState,
      threads: liveThreads.filter((t) => t.id !== "t-2"),
    };
    dynamic.slot.lifecycle.rerender(<dynamic.Component {...dynamic.props} />);
    expect(dynamic.selectedIds()).toEqual(["t-1", "t-3"]);
    spy.mockRestore();
  });

  it("B5: Escape clears selection and restores focus to active thread row", async () => {
    const { row, selectedIds } = await renderMultiList({ activeThreadId: "t-1" });
    fireEvent.click(row("t-3"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    row("t-3").focus();
    expect(document.activeElement).toBe(row("t-3"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(selectedIds()).toEqual([]);
    expect(document.activeElement).toBe(row("t-1"));
  });

  it("B6: Escape ignores defaultPrevented, open menu, active rename, and open confirmation dialog", async () => {
    const deleteFn = vi.fn().mockResolvedValue({ ok: true });
    const listCascade = vi.fn().mockResolvedValue({
      threads: [
        { threadId: "t-1", cascadeThreadIds: [] },
        { threadId: "t-2", cascadeThreadIds: [] },
      ],
    });
    const { row, selectedIds } = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: listCascade,
          delete: deleteFn,
        },
      },
    });
    fireEvent.click(row("t-2"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2"]);

    // 1. defaultPrevented
    const prevented = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    prevented.preventDefault();
    window.dispatchEvent(prevented);
    expect(selectedIds()).toEqual(["t-1", "t-2"]);

    // 2. Open More menu
    fireEvent.pointerDown(
      row("t-2").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    expect(await screen.findByRole("menuitem", { name: "Delete 2 threads" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(selectedIds()).toEqual(["t-1", "t-2"]);

    // 3. Open bulk Delete confirmation dialog (review note #2)
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete 2 threads" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(selectedIds()).toEqual(["t-1", "t-2"]);
    expect(deleteFn).not.toHaveBeenCalled();

    // 4. While renaming
    fireEvent.doubleClick(row("t-1").querySelector("span.min-w-0")!);
    expect(row("t-1").querySelector("input")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(selectedIds()).toEqual(["t-1", "t-2"]);
  });

  it("B7: pointerdown outside clears selection; inside row or role=menu preserves selection", async () => {
    const { slot, row, selectedIds } = await renderMultiList({ activeThreadId: "t-1" });
    fireEvent.click(row("t-3"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    // Inside row -> keeps selection
    fireEvent.pointerDown(row("t-2"));
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    // Inside [role="menu"] -> keeps selection
    const menuEl = document.createElement("div");
    menuEl.setAttribute("role", "menu");
    document.body.appendChild(menuEl);
    fireEvent.pointerDown(menuEl);
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);
    menuEl.remove();

    // On project header -> clears selection
    fireEvent.pointerDown(slot.getByText("Project 1"));
    expect(selectedIds()).toEqual([]);

    // Re-select and pointerdown on document.body -> clears selection
    fireEvent.click(row("t-3"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);
    fireEvent.pointerDown(document.body);
    expect(selectedIds()).toEqual([]);
  });

  it("B8: temporary loading status preserves selection once ready returns", async () => {
    const threads = makeMultiFixtureThreads();
    const projects = makeMultiFixtureProjects();
    let currentState: {
      status: "loading" | "ready";
      threads: PluginSidebarThread[];
      projects: PluginSidebarProject[];
    } = { status: "ready", threads, projects };

    const runtime = getRuntimeSdkApp();
    const spy = vi
      .spyOn(runtime, "experimental_useSidebarThreads")
      .mockImplementation(() => currentState);

    const { slot, Component, props, row, selectedIds } = await renderMultiList({
      activeThreadId: "t-1",
    });
    fireEvent.click(row("t-3"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    currentState = { status: "loading", threads: [], projects: [] };
    slot.lifecycle.rerender(<Component {...props} />);
    expect(slot.getByRole("status")).toBeTruthy();

    currentState = { status: "ready", threads, projects };
    slot.lifecycle.rerender(<Component {...props} />);
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);
    spy.mockRestore();
  });

  it("B9: Shift+Enter selects range and Shift+doubleClick does not open rename", async () => {
    const { row, selectedIds } = await renderMultiList({ activeThreadId: "t-1" });
    fireEvent.keyDown(row("t-3"), { key: "Enter", shiftKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-2", "t-3"]);

    fireEvent.doubleClick(row("t-2").querySelector("span.min-w-0")!, {
      shiftKey: true,
    });
    expect(row("t-2").querySelector("input")).toBeNull();

    fireEvent.doubleClick(row("t-2").querySelector("span.min-w-0")!, {
      metaKey: true,
    });
    expect(row("t-2").querySelector("input")).toBeNull();
  });

  it("C1 & C2: Copy button copies all selected links on selected row, or single link on unselected row", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const success = vi.spyOn(toast, "success").mockReturnValue("toast-ok");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { slot, onNavigate, row, selectedIds } = await renderMultiList({
      activeThreadId: "t-1",
    });
    fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-3"]);

    // C1: Copy on selected row t-3
    fireEvent.click(row("t-3").querySelector('[data-bb-sidebar-row-action="copy"]')!);
    const expectedBulk = [
      new URL("/projects/p-1/threads/t-1", window.location.origin).toString(),
      new URL("/projects/p-1/threads/t-3", window.location.origin).toString(),
    ].join("\n");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expectedBulk));
    expect(success).toHaveBeenCalledWith("Copied 2 thread links");
    expect(selectedIds()).toEqual(["t-1", "t-3"]);
    expect(onNavigate).not.toHaveBeenCalled();
    expect(slot.inspection.sidebarActionCalls).toEqual([]);

    // C2: Copy on unselected row t-2
    writeText.mockClear();
    success.mockClear();
    fireEvent.click(row("t-2").querySelector('[data-bb-sidebar-row-action="copy"]')!);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        new URL("/projects/p-1/threads/t-2", window.location.origin).toString(),
      ),
    );
    expect(success).toHaveBeenCalledWith("Thread link copied");
  });

  it("C3 & C4: Cmd+C, Ctrl+C and Cyrillic KeyC copy @thread mentions for multiple and single selected threads", async () => {
    const { slot, row, selectedIds } = await renderMultiList({
      activeThreadId: "t-1",
    });
    fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-3"]);

    fireEvent.keyDown(row("t-3"), { key: "c", code: "KeyC", metaKey: true });
    fireEvent.keyDown(row("t-3"), { key: "c", code: "KeyC", ctrlKey: true });
    fireEvent.keyDown(row("t-3"), { key: "с", code: "KeyC", ctrlKey: true });

    await waitFor(() =>
      expect(slot.inspection.experimental_clipboardWrites).toHaveLength(3),
    );
    for (const write of slot.inspection.experimental_clipboardWrites) {
      expect(write.text).toBe("@thread:t-1 @thread:t-3");
      const doc = new DOMParser().parseFromString(write.html ?? "", "text/html");
      expect(doc.body.querySelectorAll("span")).toHaveLength(2);
    }

    // C4: single selected thread
    fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true }); // leaves t-1
    expect(selectedIds()).toEqual(["t-1"]);
    fireEvent.keyDown(row("t-1"), { key: "c", code: "KeyC", metaKey: true });
    await waitFor(() =>
      expect(slot.inspection.experimental_clipboardWrites).toHaveLength(4),
    );
    expect(slot.inspection.experimental_clipboardWrites[3]?.text).toBe("@thread:t-1");
  });

  it("C5: mention HTML escapes special characters and quotes without injecting markup", async () => {
    const sdkApp = await import("@get-bb/plugin-sdk/app");
    const maliciousTitle = 'A "q" <img src=x>';
    const { slot, row } = await renderMultiList({
      threads: [
        makeThread({ id: "t-1", projectId: "p-1", title: maliciousTitle }),
      ],
      projects: [makeProject({ id: "p-1", name: "Project 1" })],
    });
    fireEvent.click(row("t-1"), { shiftKey: true });
    fireEvent.keyDown(row("t-1"), { key: "c", code: "KeyC", metaKey: true });

    await waitFor(() =>
      expect(slot.inspection.experimental_clipboardWrites).toHaveLength(1),
    );
    const write = slot.inspection.experimental_clipboardWrites[0]!;
    const doc = new DOMParser().parseFromString(write.html ?? "", "text/html");
    expect(doc.body.querySelector("img")).toBeNull();
    const span = doc.body.querySelector("span")!;
    expect(span).toBeTruthy();
    expect(span.textContent).toBe(`@${maliciousTitle}`);

    const expectedAttrs = sdkApp.experimental_promptMentionClipboardAttributes(
      {
        kind: "thread",
        threadId: "t-1",
        projectId: "p-1",
        label: maliciousTitle,
      },
      "@thread:t-1",
    );
    for (const [attr, val] of Object.entries(expectedAttrs)) {
      expect(span.getAttribute(attr)).toBe(val);
    }
  });

  it("C6: Cmd+C is ignored in rename input, with non-empty text selection, or with no selected threads", async () => {
    const { slot, row } = await renderMultiList();

    // No selected threads
    const evNone = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    row("t-1").dispatchEvent(evNone);
    expect(evNone.defaultPrevented).toBe(false);
    expect(slot.inspection.experimental_clipboardWrites).toHaveLength(0);

    // Select t-1, then test rename input
    fireEvent.click(row("t-1"), { shiftKey: true });
    fireEvent.doubleClick(row("t-1").querySelector("span.min-w-0")!);
    const input = row("t-1").querySelector("input")!;
    const evInput = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(evInput);
    expect(evInput.defaultPrevented).toBe(false);
    expect(slot.inspection.experimental_clipboardWrites).toHaveLength(0);
    fireEvent.keyDown(input, { key: "Escape" });

    // With non-empty window.getSelection()
    vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "selected text",
    } as Selection);
    const evSel = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    row("t-1").dispatchEvent(evSel);
    expect(evSel.defaultPrevented).toBe(false);
    expect(slot.inspection.experimental_clipboardWrites).toHaveLength(0);
  });

  it("C7: falls back to navigator.clipboard.writeText when experimental_copyToClipboard returns false, and toasts error if both fail", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const errorToast = vi.spyOn(toast, "error").mockReturnValue("toast-err");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { row } = await renderMultiList({
      experimental_copyToClipboard: () => false,
    });
    fireEvent.click(row("t-1"), { shiftKey: true });
    fireEvent.keyDown(row("t-1"), { key: "c", code: "KeyC", metaKey: true });
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("@thread:t-1"),
    );

    writeText.mockRejectedValueOnce(new Error("denied"));
    fireEvent.keyDown(row("t-1"), { key: "c", code: "KeyC", metaKey: true });
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith("Failed to copy thread mentions"),
    );
  });

  it("D1: without threadActions, single-row right click uses legacy ContextMenu and Pin calls setPinned", async () => {
    const { slot, row } = await renderMultiList();
    expect(
      slot.container.querySelector('[data-testid="bb-thread-actions-context-menu"]'),
    ).toBeNull();
    fireEvent.contextMenu(row("t-1"));
    const pinItem = screen.getByRole("menuitem", { name: "Pin" });
    fireEvent.click(pinItem);
    expect(slot.inspection.sidebarActionCalls).toContainEqual({
      method: "setPinned",
      threadId: "t-1",
      pinned: true,
    });
  });

  it("D2: with host threadActions, single-row right click renders native menu without data-selection-thread-ids", async () => {
    const runHost = vi.fn();
    const { slot, row } = await renderMultiList({
      threadActions: () => [
        {
          key: "host-custom",
          group: "1_primary",
          action: { label: "Host action", run: runHost },
        },
      ],
    });
    const wrapper = row("t-1").closest(
      '[data-testid="bb-thread-actions-context-menu"]',
    )!;
    expect(wrapper).toBeTruthy();
    expect(wrapper.getAttribute("data-selection-thread-ids")).toBeNull();

    fireEvent.contextMenu(row("t-1"));
    const item = await screen.findByRole("menuitem", { name: "Host action" });
    fireEvent.click(item);
    expect(runHost).toHaveBeenCalledTimes(1);
    expect(slot.container.querySelectorAll('[data-testid="bb-thread-actions-context-menu"]').length).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "D3: bulk right-click renders data-selection-thread-ids and Clear selection last (hasHostActions=%s)",
    async (hasHostActions) => {
      const { row, selectedIds } = await renderMultiList({
        activeThreadId: "t-1",
        threadActions: hasHostActions
          ? () => [
              {
                key: "host-single",
                group: "1_primary",
                action: { label: "Single", run: () => {} },
              },
            ]
          : undefined,
        threadBulkActions: () => [
          {
            key: "host-bulk",
            group: "1_primary",
            action: { label: "Bulk host action", run: () => {} },
          },
        ],
      });

      fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true });
      expect(selectedIds()).toEqual(["t-1", "t-3"]);

      // Re-query row after switching to bulk mode
      const targetRow = row("t-3");
      const wrapper = targetRow.closest(
        '[data-testid="bb-thread-actions-context-menu"]',
      )!;
      expect(wrapper).toBeTruthy();
      expect(wrapper.getAttribute("data-selection-thread-ids")).toBe("t-1 t-3");

      fireEvent.contextMenu(targetRow);
      const items = screen.getAllByRole("menuitem");
      expect(items[items.length - 1]?.textContent).toBe("Clear selection");

      fireEvent.click(items[items.length - 1]!);
      expect(selectedIds()).toEqual([]);
    },
  );

  it("D4: Escape in bulk native context menu closes menu, clears selection, and focuses active row", async () => {
    const { row, selectedIds } = await renderMultiList({
      activeThreadId: "t-1",
    });
    fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-3"]);

    fireEvent.contextMenu(row("t-3"));
    const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "Escape" });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(selectedIds()).toEqual([]);
    expect(document.activeElement).toBe(row("t-1"));
  });

  it("D5: native menu requestRename defers to onCloseAutoFocus on desktop and opens immediately on compact", async () => {
    const runtime = getRuntimeSdkApp();
    type CapturedProps = {
      thread: { id: string };
      requestRename?: (id: string) => void;
      onCloseAutoFocus?: (event: Event) => void;
      children?: React.ReactNode;
    };
    const capturedByThread = new Map<string, CapturedProps>();
    const spy = vi
      .spyOn(runtime, "experimental_ThreadActionsContextMenu")
      .mockImplementation((menuProps: CapturedProps) => {
        capturedByThread.set(menuProps.thread.id, menuProps);
        return <div data-testid="spy-menu">{menuProps.children}</div>;
      });

    try {
      const hostActions = () => [
        {
          key: "rename",
          group: "2_edit",
          action: { label: "Rename", run: () => {} },
        },
      ];

      // Desktop
      const desktop = await renderMultiList({
        isCompactViewport: false,
        threadActions: hostActions,
      });
      const desktopProps = capturedByThread.get("t-1")!;
      desktopProps.requestRename?.("t-1");
      expect(desktop.row("t-1").querySelector("input")).toBeNull();

      const closeEvent = new Event("focus", { cancelable: true });
      desktopProps.onCloseAutoFocus?.(closeEvent);
      expect(closeEvent.defaultPrevented).toBe(true);
      await waitFor(() => {
        const input = desktop.row("t-1").querySelector("input");
        expect(input).toBeTruthy();
        expect(document.activeElement).toBe(input);
      });
      desktop.slot.lifecycle.unmount();

      // Compact viewport
      capturedByThread.clear();
      const compact = await renderMultiList({
        isCompactViewport: true,
        threadActions: hostActions,
      });
      const compactProps = capturedByThread.get("t-1")!;
      compactProps.requestRename?.("t-1");
      await waitFor(() => {
        expect(compact.row("t-1").querySelector("input")).toBeTruthy();
      });
      compact.slot.lifecycle.unmount();
    } finally {
      spy.mockRestore();
    }
  });

  it("D6: toThreadActionTarget fills legacy defaults according to §3.6.4", async () => {
    const { toThreadActionTarget } = await import("./lib/thread-selection");

    const legacyMinimal = {
      id: "t-1",
      projectId: "p-1",
      isUnread: true,
      isArchived: false,
      isPinned: false,
      updatedAt: 1234,
    } as unknown as PluginSidebarThread;

    expect(toThreadActionTarget(legacyMinimal)).toEqual({
      id: "t-1",
      projectId: "p-1",
      parentThreadId: null,
      parentNotifications: "auto",
      archivedAt: null,
      pinnedAt: null,
      sectionId: null,
      isUnread: true,
      status: "idle",
      environment: null,
    });

    const legacyFlags = {
      ...legacyMinimal,
      isArchived: true,
      isPinned: true,
      environment: { id: "env-1", name: "Worktree", branchName: "main" },
    } as unknown as PluginSidebarThread;
    expect(toThreadActionTarget(legacyFlags)).toMatchObject({
      archivedAt: 1234,
      pinnedAt: 1234,
      environment: { id: "env-1", path: null },
    });

    const emptyEnvId = {
      ...legacyMinimal,
      environment: { id: "", path: "/tmp/ignored" },
    } as unknown as PluginSidebarThread;
    expect(toThreadActionTarget(emptyEnvId).environment).toBeNull();
  });

  it("D7: bulk More menu renders all 7 items in §3.6.5 order", async () => {
    const { row } = await renderMultiList({ activeThreadId: "t-1" });
    fireEvent.click(row("t-2"), { shiftKey: true });

    fireEvent.pointerDown(
      row("t-2").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      "Copy 2 thread links",
      "Copy 2 @thread mentions",
      "Pin 2 threads",
      "Mark 2 as unread",
      "Archive 2 threads",
      "Delete 2 threads",
      "Clear selection",
    ]);
  });

  it("D8: Pin 3 threads pins unpinned threads from the end; Mark 3 as read marks only unread", async () => {
    const threads = [
      makeThread({ id: "t-1", projectId: "p-1", title: "Thread 1", isPinned: true, isUnread: false, updatedAt: 3000, latestAttentionAt: 3000 }),
      makeThread({ id: "t-2", projectId: "p-1", title: "Thread 2", isPinned: false, isUnread: true, updatedAt: 2000, latestAttentionAt: 2000 }),
      makeThread({ id: "t-3", projectId: "p-1", title: "Thread 3", isPinned: false, isUnread: false, updatedAt: 1000, latestAttentionAt: 1000 }),
    ];
    const { slot, row } = await renderMultiList({
      activeThreadId: "t-1",
      threads,
      projects: [makeProject({ id: "p-1", name: "Project 1" })],
    });
    fireEvent.click(row("t-3"), { shiftKey: true });

    fireEvent.pointerDown(
      row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Pin 3 threads" }));
    await waitFor(() => {
      const pinCalls = slot.inspection.sidebarActionCalls.filter(
        (c) => c.method === "setPinned",
      );
      expect(pinCalls).toEqual([
        { method: "setPinned", threadId: "t-3", pinned: true },
        { method: "setPinned", threadId: "t-2", pinned: true },
      ]);
    });

    fireEvent.pointerDown(
      row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark 3 as read" }));
    await waitFor(() => {
      const readCalls = slot.inspection.sidebarActionCalls.filter(
        (c) => c.method === "setRead",
      );
      expect(readCalls).toEqual([
        { method: "setRead", threadId: "t-2", read: true },
      ]);
    });
  });

  it("D9: when all selected threads are pinned and read, offers Unpin and Mark as unread for all 3", async () => {
    const threads = [
      makeThread({ id: "t-1", projectId: "p-1", title: "Thread 1", isPinned: true, isUnread: false, updatedAt: 3000, latestAttentionAt: 3000 }),
      makeThread({ id: "t-2", projectId: "p-1", title: "Thread 2", isPinned: true, isUnread: false, updatedAt: 2000, latestAttentionAt: 2000 }),
      makeThread({ id: "t-3", projectId: "p-1", title: "Thread 3", isPinned: true, isUnread: false, updatedAt: 1000, latestAttentionAt: 1000 }),
    ];
    const { slot, row } = await renderMultiList({
      activeThreadId: "t-1",
      threads,
      projects: [makeProject({ id: "p-1", name: "Project 1" })],
    });
    fireEvent.click(row("t-3"), { shiftKey: true });

    fireEvent.pointerDown(
      row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Unpin 3 threads" }));
    await waitFor(() => {
      const pinCalls = slot.inspection.sidebarActionCalls.filter(
        (c) => c.method === "setPinned",
      );
      expect(pinCalls).toHaveLength(3);
      expect(pinCalls.every((c) => c.method === "setPinned" && c.pinned === false)).toBe(true);
    });

    fireEvent.pointerDown(
      row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Mark 3 as unread" }));
    await waitFor(() => {
      const readCalls = slot.inspection.sidebarActionCalls.filter(
        (c) => c.method === "setRead",
      );
      expect(readCalls).toHaveLength(3);
      expect(readCalls.every((c) => c.method === "setRead" && c.read === false)).toBe(true);
    });
  });

  it("D10 & D11: bulk Delete confirms via dialog, deletes only cascade roots with childThreadsConfirmed, and Cancel aborts", async () => {
    const listCascade = vi.fn().mockResolvedValue({
      threads: [
        { threadId: "t-1", cascadeThreadIds: ["t-2"] },
        { threadId: "t-2", cascadeThreadIds: [] },
        { threadId: "t-3", cascadeThreadIds: [] },
      ],
    });
    const deleteThread = vi.fn().mockResolvedValue({ ok: true });

    const { slot, row } = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: listCascade,
          delete: deleteThread,
        },
      },
    });
    fireEvent.click(row("t-3"), { shiftKey: true });

    // D11: open and cancel
    fireEvent.pointerDown(
      row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete 3 threads" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(deleteThread).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteThread).not.toHaveBeenCalled();

    // D10: open and confirm
    fireEvent.pointerDown(
      row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete 3 threads" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(deleteThread).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Delete 3 threads" }));
    await waitFor(() => expect(deleteThread).toHaveBeenCalledTimes(2));
    expect(deleteThread).toHaveBeenNthCalledWith(1, {
      threadId: "t-1",
      childThreadsConfirmed: true,
    });
    expect(deleteThread).toHaveBeenNthCalledWith(2, {
      threadId: "t-3",
      childThreadsConfirmed: true,
    });
    expect(
      slot.inspection.sidebarActionCalls.some((c) => c.method === "requestDelete"),
    ).toBe(false);
  });

  it("D12: bulk Archive skips dialog without external children, shows dialog with external children, and chunks >200 IDs", async () => {
    // 1. No external children -> immediate archiveAll
    const archiveAll1 = vi.fn().mockResolvedValue({ ok: true });
    const listCascade1 = vi.fn().mockResolvedValue({
      threads: [
        { threadId: "t-1", cascadeThreadIds: [] },
        { threadId: "t-2", cascadeThreadIds: [] },
        { threadId: "t-3", cascadeThreadIds: [] },
      ],
    });
    const noChildren = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: listCascade1,
          archiveAll: archiveAll1,
        },
      },
    });
    fireEvent.click(noChildren.row("t-3"), { shiftKey: true });
    fireEvent.pointerDown(
      noChildren.row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive 3 threads" }));
    await waitFor(() => expect(archiveAll1).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(
      noChildren.slot.inspection.sidebarActionCalls.some((c) => c.method === "archive"),
    ).toBe(false);
    noChildren.slot.lifecycle.unmount();

    // 2. One external child -> dialog mentions selected & child counts
    const archiveAll2 = vi.fn().mockResolvedValue({ ok: true });
    const listCascade2 = vi.fn().mockResolvedValue({
      threads: [
        { threadId: "t-1", cascadeThreadIds: ["t-child-ext"] },
        { threadId: "t-2", cascadeThreadIds: [] },
        { threadId: "t-3", cascadeThreadIds: [] },
      ],
    });
    const withChild = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: listCascade2,
          archiveAll: archiveAll2,
        },
      },
    });
    fireEvent.click(withChild.row("t-3"), { shiftKey: true });
    fireEvent.pointerDown(
      withChild.row("t-3").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive 3 threads" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("3");
    expect(dialog.textContent).toContain("1");
    expect(archiveAll2).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Archive 3 threads" }));
    await waitFor(() => expect(archiveAll2).toHaveBeenCalledTimes(3));
    withChild.slot.lifecycle.unmount();

    // 3. >200 selected threads -> experimental_listCascade chunked to <=200
    const manyThreads = Array.from({ length: 205 }, (_, i) =>
      makeThread({
        id: `t-${i + 1}`,
        projectId: "p-1",
        title: `Thread ${i + 1}`,
        updatedAt: 10_000 - i,
        latestAttentionAt: 10_000 - i,
      }),
    );
    const chunkSizes: number[] = [];
    const listCascadeChunked = vi.fn().mockImplementation(async (args: { threadIds: string[] }) => {
      chunkSizes.push(args.threadIds.length);
      return {
        threads: args.threadIds.map((threadId) => ({ threadId, cascadeThreadIds: [] })),
      };
    });
    const archiveAllChunked = vi.fn().mockResolvedValue({ ok: true });
    const big = await renderMultiList({
      visibleThreads: 0,
      threads: manyThreads,
      projects: [makeProject({ id: "p-1", name: "Project 1" })],
      sdk: {
        threads: {
          experimental_listCascade: listCascadeChunked,
          archiveAll: archiveAllChunked,
        },
      },
    });
    fireEvent.click(big.row("t-1"), { shiftKey: true });
    fireEvent.click(big.row("t-205"), { shiftKey: true });
    fireEvent.pointerDown(
      big.row("t-205").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive 205 threads" }));
    await waitFor(() => expect(archiveAllChunked).toHaveBeenCalledTimes(205));
    expect(chunkSizes).toEqual([200, 5]);
    big.slot.lifecycle.unmount();
  });

  it("D13 & D14: partial delete failure continues and skips toCompose when active fails; listCascade failure aborts; successful active delete calls toCompose", async () => {
    const errorToast = vi.spyOn(toast, "error").mockReturnValue("toast-err");

    // 1. listCascade rejects -> 0 deletes
    const deleteOnFail = vi.fn().mockResolvedValue({ ok: true });
    const cascadeErr = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: vi.fn().mockRejectedValue(new Error("boom")),
          delete: deleteOnFail,
        },
      },
    });
    fireEvent.click(cascadeErr.row("t-2"), { shiftKey: true });
    fireEvent.pointerDown(
      cascadeErr.row("t-2").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete 2 threads" }));
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith("Failed to delete threads"),
    );
    expect(deleteOnFail).not.toHaveBeenCalled();
    cascadeErr.slot.lifecycle.unmount();

    // 2. Active thread t-1 delete rejects, t-2 succeeds -> t-2 deleted, error toast, NO toCompose
    errorToast.mockClear();
    const partialDelete = vi
      .fn()
      .mockRejectedValueOnce(new Error("t-1 failed"))
      .mockResolvedValueOnce({ ok: true });
    const partial = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: vi.fn().mockResolvedValue({
            threads: [
              { threadId: "t-1", cascadeThreadIds: [] },
              { threadId: "t-2", cascadeThreadIds: [] },
            ],
          }),
          delete: partialDelete,
        },
      },
    });
    fireEvent.click(partial.row("t-2"), { shiftKey: true });
    fireEvent.pointerDown(
      partial.row("t-2").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete 2 threads" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete 2 threads" }));
    await waitFor(() => expect(partialDelete).toHaveBeenCalledTimes(2));
    expect(errorToast).toHaveBeenCalledWith("Failed to delete some threads");
    expect(
      partial.slot.inspection.navigateCalls.some((c) => c.method === "toCompose"),
    ).toBe(false);
    partial.slot.lifecycle.unmount();

    // 3. Active thread t-1 deleted successfully -> toCompose called
    const okDelete = vi.fn().mockResolvedValue({ ok: true });
    const successCase = await renderMultiList({
      activeThreadId: "t-1",
      sdk: {
        threads: {
          experimental_listCascade: vi.fn().mockResolvedValue({
            threads: [
              { threadId: "t-1", cascadeThreadIds: [] },
              { threadId: "t-2", cascadeThreadIds: [] },
            ],
          }),
          delete: okDelete,
        },
      },
    });
    fireEvent.click(successCase.row("t-2"), { shiftKey: true });
    fireEvent.pointerDown(
      successCase.row("t-2").querySelector('[data-bb-sidebar-row-action="menu"]')!,
      { button: 0, ctrlKey: false, pointerType: "mouse" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete 2 threads" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete 2 threads" }));
    await waitFor(() =>
      expect(
        successCase.slot.inspection.navigateCalls.some(
          (c) => c.method === "toCompose",
        ),
      ).toBe(true),
    );
    successCase.slot.lifecycle.unmount();
  });

  it("E1 & E2: passes dragThreadIds only for selected rows when >=2 threads selected, and undefined for unselected or single", async () => {
    const runtime = getRuntimeSdkApp();
    const splitSpy = vi.spyOn(runtime, "experimental_useSidebarThreadSplit");

    const { row, selectedIds } = await renderMultiList({ activeThreadId: "t-1" });

    // E2: single thread selected -> second arg is undefined
    fireEvent.click(row("t-1"), { shiftKey: true });
    expect(selectedIds()).toEqual(["t-1"]);
    const singleCallsForT1 = splitSpy.mock.calls.filter((c) => c[0] === "t-1");
    expect(singleCallsForT1[singleCallsForT1.length - 1]?.[1]).toBeUndefined();

    // E1: t-1 and t-3 selected -> dragThreadIds for t-1 and t-3, undefined for t-2
    splitSpy.mockClear();
    fireEvent.click(row("t-3"), { shiftKey: true, metaKey: true });
    expect(selectedIds()).toEqual(["t-1", "t-3"]);

    const lastCallFor = (id: string) => {
      const calls = splitSpy.mock.calls.filter((c) => c[0] === id);
      return calls[calls.length - 1];
    };
    expect(lastCallFor("t-1")?.[1]).toEqual({ dragThreadIds: ["t-1", "t-3"] });
    expect(lastCallFor("t-3")?.[1]).toEqual({ dragThreadIds: ["t-1", "t-3"] });
    expect(lastCallFor("t-2")?.[1]).toBeUndefined();
  });
});
