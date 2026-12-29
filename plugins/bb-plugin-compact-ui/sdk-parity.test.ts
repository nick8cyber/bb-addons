import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as sdkApp from "@get-bb/plugin-sdk/app";
import {
  AUDITED_SIDEBAR_SDK_EXPORTS,
  SIDEBAR_SDK_EXPORT_PATTERN,
  findUnauditedSidebarExports,
} from "./lib/host-compat";

const SCRIPT_PATH = path.resolve(
  import.meta.dirname,
  "scripts/check-upstream-thread-list.mjs",
);

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compact-ui-parity-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runUpstreamCheck(env: Record<string, string | undefined>) {
  return spawnSync(process.execPath, [SCRIPT_PATH], {
    cwd: import.meta.dirname,
    env: {
      ...process.env,
      BB_BUILTIN_THREAD_LIST_APP_JS: "",
      ...env,
    },
    encoding: "utf8",
  });
}

describe("SDK sidebar parity & upstream drift guard (PLUG-627 matrix F)", () => {
  it("F1: audits all 14 matching exports in @get-bb/plugin-sdk/app and verifies every used symbol exists", () => {
    const sdkKeys = Object.keys(sdkApp);
    const matched = sdkKeys.filter((name) =>
      SIDEBAR_SDK_EXPORT_PATTERN.test(name),
    );
    expect(matched.length).toBe(14);

    const unaudited = findUnauditedSidebarExports(sdkKeys);
    expect(
      unaudited,
      `Unaudited sidebar SDK exports: ${unaudited.join(", ")}`,
    ).toEqual([]);

    for (const [name, entry] of Object.entries(AUDITED_SIDEBAR_SDK_EXPORTS)) {
      expect(entry.reason.trim().length, `Empty reason for ${name}`).toBeGreaterThan(0);
      if (entry.status === "used") {
        expect(
          sdkKeys,
          `Audited "used" symbol missing from @get-bb/plugin-sdk/app: ${name}`,
        ).toContain(name);
      }
    }
  });

  it("F2: findUnauditedSidebarExports reports only matching unknown sidebar exports", () => {
    const sdkKeys = Object.keys(sdkApp);
    const result = findUnauditedSidebarExports([
      ...sdkKeys,
      "useSidebarThreadFuture",
      "useRpc",
    ]);
    expect(result).toEqual(["useSidebarThreadFuture"]);
  });

  it("F3: check:upstream exits 0 when every symbol in the SDK destructuring block is audited", () => {
    const dir = makeTempDir();
    const fixture = path.join(dir, "app.js");
    fs.writeFileSync(
      fixture,
      [
        "const { definePluginApp: a, experimental_useSidebarThreads: b, experimental_useSidebarThreadSplit: c, experimental_ThreadActionsContextMenu: d, experimental_useSidebarThreadPullRequest: e } = sdk;",
        "export default a(() => {});",
      ].join("\n"),
      "utf8",
    );
    const res = runUpstreamCheck({ BB_BUILTIN_THREAD_LIST_APP_JS: fixture });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("OK");
  });

  it("F4: check:upstream exits 1 with only unaudited SDK object symbols and ignores JSX/body identifiers", () => {
    const dir = makeTempDir();
    const fixture = path.join(dir, "app.js");
    fs.writeFileSync(
      fixture,
      [
        "const { definePluginApp: a, experimental_useSidebarThreads: b, useSidebarThreadFuture: c } = sdk;",
        "function View() { return '<ThreadRowNavigationProvider />'; }",
      ].join("\n"),
      "utf8",
    );
    const res = runUpstreamCheck({ BB_BUILTIN_THREAD_LIST_APP_JS: fixture });
    expect(res.status).toBe(1);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain("useSidebarThreadFuture");
    expect(combined).not.toContain("ThreadRowNavigationProvider");
  });

  it("F5: check:upstream exits 2 on missing override file or missing definePluginApp block", () => {
    const dir = makeTempDir();
    const missing = path.join(dir, "does-not-exist.js");
    const resMissing = runUpstreamCheck({
      BB_BUILTIN_THREAD_LIST_APP_JS: missing,
    });
    expect(resMissing.status).toBe(2);

    const noSdk = path.join(dir, "no-sdk.js");
    fs.writeFileSync(
      noSdk,
      "export const experimental_useSidebarThreads = () => null;",
      "utf8",
    );
    const resNoSdk = runUpstreamCheck({
      BB_BUILTIN_THREAD_LIST_APP_JS: noSdk,
    });
    expect(resNoSdk.status).toBe(2);

    const zeroMatches = path.join(dir, "zero-matches.js");
    fs.writeFileSync(
      zeroMatches,
      "const { definePluginApp: a, useRpc: b } = sdk;",
      "utf8",
    );
    const resZero = runUpstreamCheck({
      BB_BUILTIN_THREAD_LIST_APP_JS: zeroMatches,
    });
    expect(resZero.status).toBe(2);
  });

  it("F6: check:upstream selects highest numeric version (0.52.0 over 0.9.0) under HOME/.bb/app-versions", () => {
    const fakeHome = makeTempDir();
    const rel = path.join(
      "node_modules",
      "bb-app",
      "server",
      "dist",
      "builtin-plugins",
      "thread-list",
      "dist",
      "app.js",
    );
    const vOld = path.join(fakeHome, ".bb", "app-versions", "0.9.0", rel);
    const vNew = path.join(fakeHome, ".bb", "app-versions", "0.52.0", rel);
    fs.mkdirSync(path.dirname(vOld), { recursive: true });
    fs.mkdirSync(path.dirname(vNew), { recursive: true });
    // Put an unaudited symbol in 0.9.0 so choosing it would fail with exit 1.
    fs.writeFileSync(
      vOld,
      "const { definePluginApp: a, useSidebarThreadLegacyUnknown: b } = sdk;",
      "utf8",
    );
    fs.writeFileSync(
      vNew,
      "const { definePluginApp: a, experimental_useSidebarThreads: b } = sdk;",
      "utf8",
    );

    const res = runUpstreamCheck({
      HOME: fakeHome,
      BB_BUILTIN_THREAD_LIST_APP_JS: "",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("0.52.0");
  });
});
