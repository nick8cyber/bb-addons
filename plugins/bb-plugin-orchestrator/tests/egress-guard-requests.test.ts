/**
 * PLUG-648, §64.5 п.3, п.10, п.11 (r34.96): request schema, cancellation and
 * handler failures of the egress guard — acceptance T62–T65.
 * Nothing here waits for a fixed time: every step waits for its own event.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  ALLOWED_SANDBOX_TOOLS,
  CANONICAL_SANDBOX_TOOLS,
  createEgressGuard,
  type EgressGuardOptions,
} from "../src/egress-guard.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import { PUBLIC_EGRESS_SAMPLES } from "./fixtures/leak-samples.js";

const MODEL = "claude-opus-5-6";
const CHAT = "/gw/a6api/v1/chat/completions";
const HELLO = { model: MODEL, messages: [{ role: "user", content: "hello" }] };
const RESIDUAL = "unmaskable-marker";
const residualScanner = (text: string) => (text.includes(RESIDUAL) ? ["custom"] : []);

async function until(what: string, ready: () => boolean): Promise<void> {
  while (!ready()) await sleep(5);
  assert.ok(ready(), what);
}

async function setup(
  t: TestContext,
  opts: EgressGuardOptions & { baseUrl?: string; keyRef?: (dir: string) => string } = {},
) {
  const { baseUrl = "http://127.0.0.1:9/v1", keyRef, ...guardOpts } = opts;
  const dir = await mkdtemp("/tmp/bb-egress-requests-");
  const modelsJsonPath = path.join(dir, "models.json");
  await writeFile(modelsJsonPath, JSON.stringify({
    providers: { a6api: { baseUrl, api: "openai-completions", apiKey: keyRef?.(dir) ?? "$TEST_KEY", models: [{ id: MODEL }] } },
  }));
  const logs: string[] = [];
  const guard = createEgressGuard({
    modelsJsonPath,
    env: { TEST_KEY: PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey },
    hostname: "testbox",
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
    ...guardOpts,
  });
  t.after(async () => {
    await guard.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const started = await guard.start(0);
  assert.ok(started.ok);
  const port = started.port;
  const register = (over: Partial<Parameters<typeof guard.registerSession>[0]> = {}) =>
    guard.registerSession({ gatewayId: "a6api", modelId: MODEL, dlp: createDlpEngine({}), extraScanner: residualScanner, ...over });
  const post = (urlPath: string, header: string, body: unknown) =>
    fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bb-egress": header },
      body: JSON.stringify(body),
    });
  return { dir, guard, port, logs, register, post };
}

/** A gateway stub that answers at once and keeps every body it was sent. */
function recordingFetch() {
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { bodies, fetchImpl };
}

const objectTool = (name: string) => ({ type: "function", function: { name, description: "from pi", parameters: {} } });

test("T62: a broken body and a failing handler end one request, not the server", async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const secret = "text-of-the-internal-exception";
  let failSandbox = true;
  let upstream: "ok" | "breaks" = "ok";
  let breakStream = () => {};
  const fx = await setup(t, {
    runInSandboxImpl: async () => {
      if (failSandbox) throw new Error(secret);
      return { exitCode: 0, signal: null, stdout: "done", stderr: "", timedOut: false } as never;
    },
    fetchImpl: (async () => {
      if (upstream === "ok") return new Response("{}", { status: 200 });
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("first"));
          breakStream = () => controller.error(new Error(secret));
        },
      }), { status: 200 });
    }) as typeof fetch,
  });
  const sandbox = { sandboxDir: fx.dir, emptyMaskPath: "", confidentialMounts: [] } as never;
  const reg = fx.register({ sandbox });
  const count = (reason: string) => fx.logs.filter((line) => line.endsWith(`request failed: ${reason}`)).length;

  const truncated = (urlPath: string, finish: (socket: net.Socket) => void) => new Promise<string>((resolve) => {
    let answer = "";
    const socket = net.connect(fx.port, "127.0.0.1", () => {
      socket.write(`POST ${urlPath} HTTP/1.1\r\nHost: x\r\nX-BB-Egress: ${reg.headerValue}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"model":`, () => finish(socket));
    });
    socket.on("data", (chunk) => { answer += String(chunk); });
    socket.on("error", () => undefined);
    socket.on("close", () => resolve(answer));
  });

  let broken = 0;
  for (const urlPath of [CHAT, "/exec"]) {
    // The client stopped sending but still reads.
    const answer = await truncated(urlPath, (socket) => socket.end());
    assert.match(answer, /^HTTP\/1\.1 400 /, urlPath);
    assert.equal(answer.match(/HTTP\/1\.1 /g)?.length, 1, "one answer, one set of headers");
    broken += 1;
    await until("the reason is logged", () => count("request-body-broken") === broken);
    // The client is gone altogether.
    await truncated(urlPath, (socket) => socket.destroy());
    broken += 1;
    await until("the reason is logged", () => count("request-body-broken") === broken);
  }

  // The handler fails before the headers: 500 at both inputs.
  const execFailed = await fx.post("/exec", reg.headerValue, { command: "ls" });
  assert.equal(execFailed.status, 500);
  assert.doesNotMatch(await execFailed.text(), new RegExp(secret));
  const failing = fx.register({ extraScanner: () => { throw new Error(secret); } });
  const chatFailed = await fx.post(CHAT, failing.headerValue, HELLO);
  assert.equal(chatFailed.status, 500);
  assert.doesNotMatch(await chatFailed.text(), new RegExp(secret));
  assert.equal(count("internal-error"), 2);

  // After the headers the stream is broken off, never finished as if complete.
  upstream = "breaks";
  const streamed = await fx.post(CHAT, reg.headerValue, HELLO);
  assert.equal(streamed.status, 200);
  const reader = streamed.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "first");
  breakStream();
  await assert.rejects(reader.read());

  // The next request is served, and nothing leaked.
  upstream = "ok";
  failSandbox = false;
  assert.equal((await fx.post(CHAT, reg.headerValue, HELLO)).status, 200);
  assert.equal((await fx.post("/exec", reg.headerValue, { command: "ls" })).status, 200);
  await until("no request is left behind", () => fx.guard.activeRequestCount() === 0);
  assert.deepEqual(unhandled, []);
  for (const line of fx.logs) {
    assert.match(line, /^orchestrator: public-egress request failed: (?:request-body-broken|internal-error)$/);
  }
});

type Phase = "body" | "key" | "stream";
type Cancel = "revoke" | "denial" | "disconnect" | "stop";

async function cancellationCase(t: TestContext, phase: Phase, cancel: Cancel): Promise<void> {
  const arrived: string[] = [];
  const broken: string[] = [];
  const finish = new Map<string, () => void>();
  const gateway = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages: { content: string }[] };
      const name = body.messages.at(-1)!.content;
      arrived.push(name);
      res.on("close", () => { if (!res.writableFinished) broken.push(name); });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("first;");
      if (phase === "stream") finish.set(name, () => res.end("last"));
      else res.end("last");
    });
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => { gateway.close(() => resolve()); gateway.closeAllConnections(); }));

  const fx = await setup(t, {
    baseUrl: `http://127.0.0.1:${(gateway.address() as net.AddressInfo).port}/v1`,
    ...(phase === "key" ? {
      keyCommandTimeoutMs: 120_000,
      keyRef: (dir: string) => `!echo x >> ${dir}/waiting; while [ -d ${dir} ] && [ ! -e ${dir}/release ]; do sleep 0.02; done; echo key`,
    } : {}),
  });
  const a = fx.register();
  const b = fx.register();

  const open = (name: string, header: string) => {
    const payload = JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: name }] });
    let text = "";
    let settled: { status: number; text: string; complete: boolean } | null = null;
    const req = http.request({
      host: "127.0.0.1", port: fx.port, path: CHAT, method: "POST", agent: false,
      headers: { "x-bb-egress": header, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
    }, (res) => {
      res.on("data", (chunk) => { text += String(chunk); });
      res.on("error", () => undefined);
      res.on("close", () => { settled = { status: res.statusCode ?? 0, text, complete: res.complete }; });
    });
    req.on("error", () => { settled ??= { status: 0, text, complete: false }; });
    req.write(payload.slice(0, 10));
    if (phase !== "body") req.end(payload.slice(10));
    return {
      name, req, text: () => text, result: () => settled,
      proceed: () => { if (phase === "body") req.end(payload.slice(10)); else if (phase === "stream") finish.get(name)!(); },
    };
  };
  const clients = [open("a1", a.headerValue), open("a2", a.headerValue), open("b1", b.headerValue)];
  await until("all requests are inside the guard", () => fx.guard.activeRequestCount() === 3);
  if (phase === "key") {
    await until("all requests wait for the key", () =>
      existsSync(`${fx.dir}/waiting`) && readFileSync(`${fx.dir}/waiting`, "utf8").length === 6);
  }
  if (phase === "stream") await until("all streams have started", () => clients.every((c) => c.text() === "first;"));

  if (cancel === "revoke") fx.guard.revokeSession(a.token);
  if (cancel === "stop") await fx.guard.stop();
  if (cancel === "disconnect") clients[0]!.req.destroy();
  if (cancel === "denial") {
    const refused = await fx.post(CHAT, a.headerValue, { model: MODEL, messages: [{ role: "user", content: RESIDUAL }] });
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /residual-finding/);
  }
  const cancelled = { revoke: ["a1", "a2"], denial: ["a1", "a2"], disconnect: ["a1"], stop: ["a1", "a2", "b1"] }[cancel];
  const survivors = clients.filter((c) => !cancelled.includes(c.name));

  // Cancelled requests end by themselves: nothing has been released yet.
  await until("cancelled requests are over", () =>
    fx.guard.activeRequestCount() === survivors.length &&
    clients.every((c) => !cancelled.includes(c.name) || c.result() !== null));
  if (phase === "stream") {
    await until("the gateway sees them broken", () => broken.length === cancelled.length);
    assert.deepEqual([...broken].sort(), cancelled);
  }
  if (phase === "key") await writeFile(`${fx.dir}/release`, "");
  for (const c of survivors) c.proceed();
  await until("the rest finish", () => survivors.every((c) => c.result() !== null));
  for (const c of survivors) {
    assert.deepEqual(c.result(), { status: 200, text: "first;last", complete: true }, c.name);
  }
  for (const c of clients) {
    if (cancelled.includes(c.name)) assert.doesNotMatch(c.result()!.text, /last/, c.name);
  }
  await until("controllers are gone", () => fx.guard.activeRequestCount() === 0);
  assert.deepEqual([...arrived].sort(), phase === "stream" ? ["a1", "a2", "b1"] : survivors.map((c) => c.name));
  assert.deepEqual([...broken].sort(), phase === "stream" ? cancelled : []);
}

for (const phase of ["body", "key", "stream"] as const) {
  for (const cancel of ["revoke", "denial", "disconnect", "stop"] as const) {
    test(`T63: ${cancel} while a request waits for its ${phase}`, (t) => cancellationCase(t, phase, cancel));
  }
}

test("T26: the refusal waits neither for a hanging nor for a failing content-denied callback", { timeout: 20_000 }, async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const fx = await setup(t);
  const callbacks: Record<string, () => void | Promise<void>> = {
    hangs: () => new Promise<void>(() => undefined),
    rejects: async () => { throw new Error("text-of-the-callback-error"); },
    throws: () => { throw new Error("text-of-the-callback-error"); },
  };
  for (const [name, callback] of Object.entries(callbacks)) {
    let called = 0;
    const reg = fx.register({ onContentDenied: () => { called += 1; return callback(); } });
    const res = await fx.post(CHAT, reg.headerValue, { model: MODEL, messages: [{ role: "user", content: RESIDUAL }] });
    assert.equal(res.status, 403, name);
    assert.match(await res.text(), /public-egress-denied/);
    assert.equal(called, 1);
    assert.equal(fx.guard.hasActiveSession(reg.token), false);
  }
  await until("both failures are logged", () => fx.logs.filter((line) => line.endsWith("content-denied callback failed")).length === 2);
  assert.doesNotMatch(fx.logs.join("\n"), /text-of-the-callback-error/);
  assert.deepEqual(unhandled, []);
});

test("T27: the guard names the type of an answer itself and passes on no header of the gateway", async (t) => {
  const key = PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey;
  let answer: () => Response = () => new Response("{}");
  const fx = await setup(t, { fetchImpl: (async () => answer()) as typeof fetch });
  const reg = fx.register();
  const cases: [number, string | null, string, string][] = [
    [200, `text/event-stream; charset=${key}`, "data: {}\n\n", "text/event-stream"],
    [200, "Text/Event-Stream", "data: {}\n\n", "text/event-stream"],
    [200, `application/json; note=${key}`, "{}", "application/json"],
    [200, `text/event-stream-${key}`, "{}", "application/json"],
    [200, null, "{}", "application/json"],
    [402, `application/json; note=${key}`, JSON.stringify({ error: { message: `insufficient_quota ${key}` } }), "application/json"],
    [500, "text/event-stream", JSON.stringify({ error: 1 }), "application/json"],
    [502, "text/html", `<h1>${key}</h1>`, "text/plain; charset=utf-8"],
    [502, "text/event-stream", `data: ${key}`, "text/plain; charset=utf-8"],
    [500, "application/json", "", "text/plain; charset=utf-8"],
  ];
  for (const [status, type, body, expected] of cases) {
    answer = () => {
      const res = new Response(new TextEncoder().encode(body), { status, headers: { "x-note": key, ...(type ? { "content-type": type } : {}) } });
      return res;
    };
    const res = await fx.post(CHAT, reg.headerValue, HELLO);
    const name = `${status} ${type}`;
    assert.equal(res.status, status, name);
    assert.equal(res.headers.get("content-type"), expected, name);
    assert.equal(JSON.stringify([...res.headers]).includes(key), false, name);
    assert.equal((await res.text()).includes(key), false, name);
  }
});

test("T63: /exec does not run after its admission ended", async (t) => {
  let runs = 0;
  const fx = await setup(t, { runInSandboxImpl: async () => { runs += 1; return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false } as never; } });
  const reg = fx.register({ sandbox: { sandboxDir: fx.dir, emptyMaskPath: "", confidentialMounts: [] } as never });
  const payload = JSON.stringify({ command: "ls" });
  const status = await new Promise<number>((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: fx.port, path: "/exec", method: "POST", agent: false,
      headers: { "x-bb-egress": reg.headerValue, "content-length": payload.length, expect: "100-continue" },
    }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on("error", reject);
    // `100 Continue` means the guard has the headers and has authenticated them.
    req.on("continue", () => { fx.guard.revokeSession(reg.token); req.end(payload); });
    req.flushHeaders();
  });
  assert.equal(status, 403);
  assert.equal(runs, 0);
});

test("T64: every known field is rebuilt by the schema or refuses the request", async (t) => {
  const gw = recordingFetch();
  const fx = await setup(t, { fetchImpl: gw.fetchImpl });
  const reg = fx.register();
  const send = async (over: Record<string, unknown>) => {
    const before = gw.bodies.length;
    const response = await fx.post(CHAT, reg.headerValue, { ...HELLO, ...over });
    await response.text();
    return { status: response.status, sent: gw.bodies.slice(before) };
  };

  const good: [string, Record<string, unknown>][] = [
    ["stream", { stream: true }],
    ["stream", { stream: false }],
    ["parallel_tool_calls", { parallel_tool_calls: false }],
    ["stream_options", { stream: true, stream_options: { include_usage: true } }],
    ["stream_options", { stream: true, stream_options: {} }],
    ["max_tokens", { max_tokens: 1 }],
    ["max_tokens", { max_tokens: Number.MAX_SAFE_INTEGER }],
    ["max_completion_tokens", { max_completion_tokens: 1 }],
    ["temperature", { temperature: 0 }],
    ["temperature", { temperature: 2 }],
    ...["none", "minimal", "low", "medium", "high", "xhigh"].map(
      (v): [string, Record<string, unknown>] => ["reasoning_effort", { reasoning_effort: v }]),
  ];
  for (const [field, over] of good) {
    const { status, sent } = await send({ ...over, metadata: { user: "x" }, seed: 1 });
    assert.equal(status, 200, JSON.stringify(over));
    const { messages, model, ...rest } = sent[0]!;
    assert.equal(model, MODEL);
    assert.deepEqual((messages as unknown[]).slice(1), HELLO.messages);
    assert.deepEqual(rest, over, `${field}: checked value only, unknown fields dropped`);
  }
  const toolsSent = await send({ tools: [objectTool("read"), objectTool("web_fetch"), objectTool("read"), {}] });
  assert.deepEqual(toolsSent.sent[0]!.tools, [CANONICAL_SANDBOX_TOOLS.read]);

  const bad: Record<string, unknown>[] = [
    { stream: "true" }, { stream: 1 }, { stream: null },
    { parallel_tool_calls: "false" }, { parallel_tool_calls: 0 },
    { stream_options: { include_usage: true } },
    { stream: false, stream_options: { include_usage: true } },
    { stream: true, stream_options: "x" }, { stream: true, stream_options: [] }, { stream: true, stream_options: null },
    { stream: true, stream_options: { include_usage: "true" } },
    { stream: true, stream_options: { include_usage: true, extra: 1 } },
    ...["max_tokens", "max_completion_tokens"].flatMap((f) =>
      ["100", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null].map((v) => ({ [f]: v }))),
    { temperature: "1" }, { temperature: -0.01 }, { temperature: 2.01 }, { temperature: null },
    { reasoning_effort: "max" }, { reasoning_effort: "" }, { reasoning_effort: 1 }, { reasoning_effort: "HIGH" },
    { tools: "read" }, { tools: { 0: objectTool("read") } }, { tools: null },
    { tools: [objectTool("read"), "read"] }, { tools: [1] }, { tools: [null] }, { tools: [[]] },
    { messages: [] }, { messages: "hello" }, { messages: undefined }, { messages: ["hello"] },
    { messages: [{ role: "system", content: "s" }] },
    { messages: [{ role: "system", content: "s" }, { role: "developer", content: "d" }] },
    { model: undefined }, { model: [MODEL] },
  ];
  for (const over of bad) {
    const { status, sent } = await send(over);
    assert.equal(status, 403, JSON.stringify(over));
    assert.equal(sent.length, 0, JSON.stringify(over));
  }
});

test("T65: tool_choice is rebuilt from a checked name", async (t) => {
  const gw = recordingFetch();
  const fx = await setup(t, { fetchImpl: gw.fetchImpl });
  const reg = fx.register();
  const all = ALLOWED_SANDBOX_TOOLS.map(objectTool);
  const send = async (tool_choice: unknown, over: { tools?: unknown } = { tools: all }) => {
    const before = gw.bodies.length;
    const response = await fx.post(CHAT, reg.headerValue, { ...HELLO, ...over, tool_choice });
    await response.text();
    return { status: response.status, sent: gw.bodies.slice(before) };
  };
  const named = (name: unknown) => ({ type: "function", function: { name } });

  assert.equal(ALLOWED_SANDBOX_TOOLS.length, 7);
  for (const choice of ["auto", "none", "required", ...ALLOWED_SANDBOX_TOOLS.map(named)]) {
    const { status, sent } = await send(choice);
    assert.equal(status, 200, JSON.stringify(choice));
    assert.deepEqual(sent[0]!.tool_choice, choice);
    assert.deepEqual(sent[0]!.tools, ALLOWED_SANDBOX_TOOLS.map((name) => CANONICAL_SANDBOX_TOOLS[name]));
  }

  const refused: [unknown, { tools?: unknown }?][] = [
    [named("web_fetch")], [named("web_fetch"), { tools: [...all, objectTool("web_fetch")] }],
    [named("bash"), { tools: [objectTool("read")] }], [named("bash"), { tools: [] }], [named("bash"), {}],
    ["any"], ["AUTO"], [""], [1], [true], [null], [[]], [["auto"]],
    [{}], [{ type: "function" }], [{ function: { name: "read" } }], [{ type: "tool", function: { name: "read" } }],
    [{ type: "function", function: "read" }], [{ type: "function", name: "read" }], [named(undefined)], [named(["read"])],
    [{ ...named("read"), extra: 1 }], [{ type: "function", function: { name: "read", strict: true } }],
  ];
  for (const [choice, over] of refused) {
    const { status, sent } = await send(choice, over);
    assert.equal(status, 403, JSON.stringify(choice));
    assert.equal(sent.length, 0, JSON.stringify(choice));
  }
});
