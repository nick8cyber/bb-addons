import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isThreadGoneError, THREAD_GONE_CODES } from "../src/errors.js";
import {
  BB_THREAD_GONE_FIXTURE,
  makeBbThreadGoneError,
} from "./helpers/bb-thread-gone.js";

const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

test("PLUG-557 (§46.3 п.1): recorded BB fixture carries version, status, call and BbHttpError shape", () => {
  assert.match(BB_THREAD_GONE_FIXTURE.bbVersion, /^\d+\.\d+\.\d+/);
  assert.equal(BB_THREAD_GONE_FIXTURE.call, "threads.get");
  assert.equal(BB_THREAD_GONE_FIXTURE.status, 404);
  assert.equal(BB_THREAD_GONE_FIXTURE.error.name, "BbHttpError");
  assert.equal(BB_THREAD_GONE_FIXTURE.error.message, "HTTP 404: Thread not found");
  assert.equal(BB_THREAD_GONE_FIXTURE.error.code, "thread_not_found");
  assert.equal(BB_THREAD_GONE_FIXTURE.error.status, 404);
  assert.deepEqual(BB_THREAD_GONE_FIXTURE.error.body, {
    code: "thread_not_found",
    message: "Thread not found",
  });
  assert.ok(!JSON.stringify(BB_THREAD_GONE_FIXTURE).includes("ok\":false"));
});

test("PLUG-557 (§46.3 п.2): isThreadGoneError matches THREAD_GONE_CODES structurally only", () => {
  assert.deepEqual([...THREAD_GONE_CODES], ["not_found", "thread_not_found"]);

  // Positive cases: BbHttpError from fixture, fixture error object, both codes.
  const bbErr = makeBbThreadGoneError();
  assert.ok(bbErr instanceof Error);
  assert.equal(bbErr.name, "BbHttpError");
  assert.equal(bbErr.message, "HTTP 404: Thread not found");
  assert.equal(bbErr.code, "thread_not_found");
  assert.equal(bbErr.status, 404);
  assert.deepEqual(bbErr.body, { code: "thread_not_found", message: "Thread not found" });

  assert.equal(isThreadGoneError(bbErr), true);
  assert.equal(isThreadGoneError(BB_THREAD_GONE_FIXTURE.error), true);
  assert.equal(isThreadGoneError(makeBbThreadGoneError("not_found")), true);
  assert.equal(isThreadGoneError({ code: "thread_not_found" }), true);
  assert.equal(isThreadGoneError({ code: "not_found" }), true);

  // Negative cases: foreign 404s, bare 404, 500, network errors, plain text, primitives, CLI wrapper.
  const negatives: Array<[string, unknown]> = [
    ["environment_not_found (404)", { code: "environment_not_found", status: 404 }],
    ["plugin_not_found (404)", { code: "plugin_not_found", status: 404 }],
    ["task_not_found (404)", { code: "task_not_found", status: 404 }],
    ["unknown_method (404)", { code: "unknown_method", status: 404 }],
    ["bare status 404 without code", { status: 404 }],
    ["status 500", { status: 500 }],
    ["network ECONNRESET", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ["network ENOTFOUND", Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })],
    ["plain Error with Thread not found text", new Error("Thread not found")],
    ["null", null],
    ["undefined", undefined],
    ["raw string thread_not_found", "thread_not_found"],
    ["raw string not_found", "not_found"],
    [
      "CLI JSON envelope without top-level code",
      { ok: false, error: { code: "thread_not_found", message: "HTTP 404: Thread not found" } },
    ],
    ["unknown future code", { code: "some_unknown_code", status: 404 }],
  ];
  for (const [label, value] of negatives) {
    assert.equal(isThreadGoneError(value), false, `expected false for: ${label}`);
  }
});

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

test("PLUG-557 (§46.3 п.6): no duplicate not_found/thread_not_found code comparisons outside src/errors.ts", () => {
  const files = [
    join(PLUGIN_ROOT, "server.ts"),
    ...collectTsFiles(join(PLUGIN_ROOT, "src")),
  ];
  const literalRe = /["'](?:thread_)?not_found["']/;
  const offenders: string[] = [];

  for (const file of files) {
    const rel = relative(PLUGIN_ROOT, file).replace(/\\/g, "/");
    if (rel === "src/errors.ts") continue;
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (literalRe.test(lines[i]!)) {
        offenders.push(`${rel}:${i + 1}: ${lines[i]!.trim()}`);
      }
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `Thread-gone code comparison must live only in src/errors.ts; found:\n${offenders.join("\n")}`,
  );
});
