import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PI_ULTRA_EXTENSION_SOURCE,
  PI_ULTRA_MIN_INTERVAL_MS,
  PI_ULTRA_TIMEOUT_MS,
  createPiUltraUsage,
  parsePiUltraOutput,
} from "./pi-ultra-usage";

const line = (value: unknown) => `BB_PI_ULTRA_USAGE ${JSON.stringify(value)}\n`;

describe("Google AI Ultra through Pi (§9)", () => {
  let home: string;
  let now: number;
  let output: string;
  const spawn = vi.fn((_bin: string, _args: string[], _options: Record<string, unknown>) => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stderr.emit("data", output);
      child.emit("close", 0);
    });
    return child;
  });
  const signIn = (auth: unknown) => {
    fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    fs.writeFileSync(path.join(home, ".pi", "agent", "auth.json"), JSON.stringify(auth));
  };
  const make = () => createPiUltraUsage({ userHome: () => home, now: () => now, spawn });

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ultra-"));
    now = 1_800_000_000_000;
    output = line({ remainingPercentage: 72.5, resetTime: "2027-01-01T08:00:00Z" });
    spawn.mockClear();
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("turns the remaining share into a used monthly window", () => {
    expect(parsePiUltraOutput("noise\n" + output)).toEqual({
      status: "ok",
      accountEmail: null,
      planLabel: "Ultra",
      windows: [
        { label: "Месячный лимит", usedPercent: 27.5, resetsAt: "2027-01-01T08:00:00.000Z", cost: null },
      ],
    });
  });

  it("reports an expired sign-in and unusable output", () => {
    expect(parsePiUltraOutput(line({ expired: true }))).toEqual({ status: "expired" });
    for (const bad of ["", "BB_PI_ULTRA_USAGE {", line(null), line({ error: "HTTP 500" }), line({ remainingPercentage: "9" })]) {
      expect(parsePiUltraOutput(bad).status).toBe("error");
    }
  });

  it("shows nothing and never starts Pi without the Ultra sign-in", async () => {
    expect(await make().read(true)).toBeNull();
    signIn({ "openai-codex": {} });
    expect(await make().read(true)).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("polls at most once per interval unless forced, and shares a running poll", async () => {
    signIn({ "google-ai-ultra": {} });
    const usage = make();
    await Promise.all([usage.read(false), usage.read(false)]);
    now += PI_ULTRA_MIN_INTERVAL_MS - 1;
    await usage.read(false);
    expect(spawn).toHaveBeenCalledTimes(1);
    now += 1;
    await usage.read(false);
    await usage.read(true);
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn.mock.calls[0]![1]).toContain("/bb-ultra-usage");
  });

  it("keeps the last data with a warning when a refresh fails", async () => {
    signIn({ "google-ai-ultra": {} });
    const usage = make();
    await usage.read(false);
    output = line({ error: "HTTP 503" });
    const card = await usage.read(true);
    expect(card?.usage.status).toBe("ok");
    expect(card?.warning).toMatch(/последние данные/);
    expect(usage.peek()).toBe(card);
  });

  it("a hung Pi is killed with its process group and does not hold the panel", async () => {
    signIn({ "google-ai-ultra": {} });
    const usage = make();
    await usage.read(false);
    vi.useFakeTimers();
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      // No "close" ever comes: a grandchild keeps the pipes open.
      const hung = Object.assign(new EventEmitter(), { pid: 4242, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
      spawn.mockImplementationOnce(() => hung as any);
      const reading = usage.read(true);
      await vi.advanceTimersByTimeAsync(PI_ULTRA_TIMEOUT_MS);
      const card = await reading;
      expect(kill).toHaveBeenCalledWith(-4242, "SIGKILL");
      expect(card?.usage.status).toBe("ok");
      expect(card?.warning).toMatch(/последние данные/);
    } finally {
      kill.mockRestore();
      vi.useRealTimers();
    }
    // The next refresh starts a new Pi instead of waiting for the hung one.
    expect((await usage.read(true))?.warning).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(3);
    expect(spawn.mock.calls[2]![2]).toMatchObject({ cwd: home, detached: true, env: { HOME: home } });
  });

  it("a missing pi binary is an error card, not a crash", async () => {
    signIn({ "google-ai-ultra": {} });
    spawn.mockImplementationOnce(() => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => child.emit("error", Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT" })));
      return child as any;
    });
    expect(await make().read(false)).toEqual({
      usage: { status: "error", message: "Не удалось запустить Pi." },
      warning: null,
    });
  });

  it("an expired sign-in replaces old data, and signing out removes the card", async () => {
    signIn({ "google-ai-ultra": {} });
    const usage = make();
    await usage.read(false);
    output = line({ expired: true });
    expect(await usage.read(true)).toEqual({ usage: { status: "expired" }, warning: null });
    signIn({});
    expect(usage.peek()).toBeNull();
    expect(await usage.read(true)).toBeNull();
    expect(usage.polledAt()).toBeNull();
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("extension: only a rejected sign-in counts as expired, a failed token refresh is an error", async () => {
    const url = "data:text/javascript," + encodeURIComponent(PI_ULTRA_EXTENSION_SOURCE);
    const { default: extension } = await import(/* @vite-ignore */ url);
    const run = async (auth: unknown) => {
      let handler: any;
      extension({ registerCommand: (_name: string, command: any) => (handler = command.handler) });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await handler("", {
          modelRegistry: {
            getAll: () => [{ provider: "google-ai-ultra" }],
            getApiKeyAndHeaders: async () => auth,
          },
        });
        return parsePiUltraOutput(String(log.mock.calls[0]![0]));
      } finally {
        log.mockRestore();
      }
    };
    const expired = "Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.";
    expect(await run({ ok: false, error: expired })).toEqual({ status: "expired" });
    expect((await run({ ok: false, error: "fetch failed" })).status).toBe("error");
  });
});
