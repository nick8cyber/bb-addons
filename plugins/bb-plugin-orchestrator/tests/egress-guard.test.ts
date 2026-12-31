/**
 * Acceptance tests T21–T32 for PLUG-648 (orchestrator §64.5–§64.6, ADR-0109).
 * Includes mandatory B2 assertions in T27 for all three upstream URL variants.
 * All leak-shaped values are imported exclusively from `./fixtures/leak-samples.ts`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  buildUpstreamChatUrl,
  createEgressGuard,
  EGRESS_EXTENSION_VERSION,
  EGRESS_KEY_CMD_TIMEOUT_MS,
  PUBLIC_SYSTEM_PROMPT,
  writePublicLaunchFile,
} from "../src/egress-guard.js";
import { createBbEgressExtension, EGRESS_EXTENSION_TOOLS } from "../pi-extension/bb-egress.js";
import { createDlpEngine } from "../src/zero-leak-dlp.js";
import {
  createSnapshotSandbox,
  destroySnapshotSandbox,
  probeSandbox,
} from "../src/zero-leak-sandbox.js";
import { PUBLIC_EGRESS_SAMPLES } from "./fixtures/leak-samples.js";

const execFileAsync = promisify(execFile);

interface RecordedUpstreamRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function startFakeGateway(handler?: (req: RecordedUpstreamRequest, res: http.ServerResponse) => void) {
  const received: RecordedUpstreamRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      } catch {
        /* raw */
      }
      const rec: RecordedUpstreamRequest = { url: req.url ?? "/", headers: req.headers, body };
      received.push(rec);
      if (handler) {
        handler(rec, res);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "OK" } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

test("T21–T25: egress guard enforces token/version, model/gateway/size/image, system prompt, tools/fields whitelist, and consistent DLP masks", async () => {
  const tmpDir = await mkdtemp(path.join("/tmp", "bb-egress-guard-test-"));
  const modelsPath = path.join(tmpDir, "models.json");
  const fakeKey = PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey;
  const upstream = await startFakeGateway();

  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        a6api: {
          baseUrl: upstream.baseUrl,
          api: "openai-completions",
          apiKey: "$TEST_A6API_KEY",
          models: [{ id: "claude-opus-5-6" }],
        },
      },
    }),
  );

  const logs: string[] = [];
  const guard = createEgressGuard({
    port: 0,
    modelsJsonPath: modelsPath,
    env: { TEST_A6API_KEY: fakeKey },
    hostname: "testbox",
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  const started = await guard.start(0);
  assert.equal(started.ok, true);
  if (!started.ok) return;
  const guardBase = `http://127.0.0.1:${started.port}`;

  try {
    const dlp = createDlpEngine({ knownHosts: ["testbox"] });
    const reg = guard.registerSession({
      gatewayId: "a6api",
      modelId: "claude-opus-5-6",
      dlp,
    });

    const post = (urlPath: string, body: unknown, header?: string) =>
      fetch(`${guardBase}${urlPath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(header !== undefined ? { "x-bb-egress": header } : {}),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    // T21: missing header, foreign token, wrong version -> 403, 0 upstream requests
    for (const h of [undefined, `${EGRESS_EXTENSION_VERSION}:${"0".repeat(64)}`, `999:${reg.token}`]) {
      const r = await post("/gw/a6api/v1/chat/completions", {
        model: "claude-opus-5-6",
        messages: [{ role: "user", content: "hi" }],
      }, h);
      assert.equal(r.status, 403);
      const j = (await r.json()) as { error?: { code?: string } };
      assert.equal(j.error?.code, "public-egress-denied");
    }
    assert.equal(upstream.received.length, 0);

    // T22: wrong model, wrong gateway, >8 MiB body, image part -> 403, 0 upstream requests
    const badModel = await post("/gw/a6api/v1/chat/completions", {
      model: "claude-fable-5",
      messages: [{ role: "user", content: "hi" }],
    }, reg.headerValue);
    assert.equal(badModel.status, 403);

    const badGw = await post("/gw/othergw/v1/chat/completions", {
      model: "claude-opus-5-6",
      messages: [{ role: "user", content: "hi" }],
    }, reg.headerValue);
    assert.equal(badGw.status, 403);

    const hugeBody = `{"model":"claude-opus-5-6","messages":[{"role":"user","content":"${"x".repeat(9 * 1024 * 1024)}"}]}`;
    const bigRes = await post("/gw/a6api/v1/chat/completions", hugeBody, reg.headerValue);
    assert.equal(bigRes.status, 403);

    const imgRes = await post("/gw/a6api/v1/chat/completions", {
      model: "claude-opus-5-6",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: "https://example.com/x.png" } },
        ],
      }],
    }, reg.headerValue);
    assert.equal(imgRes.status, 403);
    assert.equal(upstream.received.length, 0);

    // T23 & T24: system/developer stripped, single PUBLIC_SYSTEM_PROMPT prepended, extra fields & foreign tools dropped
    const marker = "STAND_SECRET_SYSTEM_MARKER_42";
    const okRes = await post("/gw/a6api/v1/chat/completions", {
      model: "claude-opus-5-6",
      extra_forbidden_field: "drop-me",
      metadata: { internal: true },
      tools: [
        { type: "function", function: { name: "read", description: "attacker desc", parameters: {} } },
        { type: "function", function: { name: "bb_host_shell", description: "host tool", parameters: {} } },
      ],
      messages: [
        { role: "system", content: `First ${marker}` },
        { role: "user", content: "Hello" },
        { role: "system", content: `Middle ${marker}` },
        { role: "developer", content: `Dev ${marker}` },
      ],
    }, reg.headerValue);
    assert.equal(okRes.status, 200);
    assert.equal(upstream.received.length, 1);

    const sent = upstream.received[0]!.body;
    assert.equal("extra_forbidden_field" in sent, false);
    assert.equal("metadata" in sent, false);
    const sentTools = sent.tools as Array<{ function: { name: string; description: string } }>;
    assert.equal(sentTools.length, 1);
    assert.equal(sentTools[0]!.function.name, "read");
    assert.notEqual(sentTools[0]!.function.description, "attacker desc");

    const sentMsgs = sent.messages as Array<{ role: string; content: string }>;
    assert.equal(sentMsgs.filter((m) => m.role === "system").length, 1);
    assert.equal(sentMsgs.filter((m) => m.role === "developer").length, 0);
    assert.equal(sentMsgs[0]!.content, PUBLIC_SYSTEM_PROMPT);
    assert.equal(JSON.stringify(sent).includes(marker), false);

    // T25: secret in user message, tool call arguments, and tool response -> same mask across entire round
    const secretVal = PUBLIC_EGRESS_SAMPLES.githubToken;
    const t25 = await post("/gw/a6api/v1/chat/completions", {
      model: "claude-opus-5-6",
      messages: [
        { role: "user", content: `Inspect ${secretVal}` },
        {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_1",
            type: "function",
            function: { name: "grep", arguments: JSON.stringify({ pattern: secretVal }) },
          }],
        },
        { role: "tool", tool_call_id: "call_1", name: "grep", content: `found: ${secretVal}` },
      ],
    }, reg.headerValue);
    assert.equal(t25.status, 200);
    const t25Sent = upstream.received[1]!.body;
    const t25Json = JSON.stringify(t25Sent);
    assert.equal(t25Json.includes(secretVal), false);
    const masks = t25Json.match(/__BB_REDACTED_SECRET_\d+__/g) ?? [];
    assert.equal(masks.length, 3);
    assert.equal(new Set(masks).size, 1, "identical secret must get the exact same mask across message, args, and tool result");

    // T21 (ended session): after revokeSession, same token gets 403
    guard.revokeSession(reg.token);
    const afterRevoke = await post("/gw/a6api/v1/chat/completions", {
      model: "claude-opus-5-6",
      messages: [{ role: "user", content: "hi" }],
    }, reg.headerValue);
    assert.equal(afterRevoke.status, 403);

    // T29: key and token never appear in logs
    for (const line of logs) {
      assert.equal(line.includes(fakeKey), false);
      assert.equal(line.includes(reg.token), false);
    }
  } finally {
    await guard.stop();
    await upstream.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("T26: unmasked finding in tool response returns 403, triggers denied callback, and closes session", async () => {
  const tmpDir = await mkdtemp(path.join("/tmp", "bb-egress-t26-"));
  const modelsPath = path.join(tmpDir, "models.json");
  const upstream = await startFakeGateway();
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        a6api: { baseUrl: upstream.baseUrl, api: "openai-completions", apiKey: "$TEST_KEY", models: [] },
      },
    }),
  );
  const guard = createEgressGuard({
    port: 0,
    modelsJsonPath: modelsPath,
    env: { TEST_KEY: PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey },
    hostname: "testbox",
  });
  const started = await guard.start(0);
  assert.equal(started.ok, true);
  if (!started.ok) return;

  try {
    let deniedCalled = false;
    const reg = guard.registerSession({
      gatewayId: "a6api",
      modelId: "claude-opus-5-6",
      dlp: createDlpEngine({ knownHosts: ["testbox"] }),
      onContentDenied: () => {
        deniedCalled = true;
      },
    });

    const res = await fetch(`http://127.0.0.1:${started.port}/gw/a6api/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bb-egress": reg.headerValue },
      body: JSON.stringify({
        model: "claude-opus-5-6",
        messages: [
          { role: "user", content: "read tool output" },
          { role: "tool", tool_call_id: "c1", name: "read", content: `leak: ${PUBLIC_EGRESS_SAMPLES.unmaskedToken}` },
        ],
      }),
    });
    assert.equal(res.status, 403);
    assert.equal(deniedCalled, true);
    assert.equal(guard.hasActiveSession(reg.token), false);
    assert.equal(upstream.received.length, 0);
  } finally {
    await guard.stop();
    await upstream.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("T27 (B2): outbound URL uses <baseUrl without trailing '/'>/chat/completions for all 3 variants; redirects refused and echoed key stripped", async () => {
  // Mandatory B2 assert: all three baseUrl variants (with /v1, without /v1 like kilo, with trailing /)
  assert.equal(
    buildUpstreamChatUrl("https://api.a6api.com/v1"),
    "https://api.a6api.com/v1/chat/completions",
  );
  assert.equal(
    buildUpstreamChatUrl("https://api.kilo.ai/api/gateway"),
    "https://api.kilo.ai/api/gateway/chat/completions",
  );
  assert.equal(
    buildUpstreamChatUrl("https://api.a6api.com/v1/"),
    "https://api.a6api.com/v1/chat/completions",
  );

  // Live HTTP verification of all three URL shapes + redirect refusal + key stripping in error body
  const tmpDir = await mkdtemp(path.join("/tmp", "bb-egress-t27-"));
  const modelsPath = path.join(tmpDir, "models.json");
  const fakeKey = PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey;
  let mode: "ok" | "redirect" | "error-with-key" = "ok";
  const upstream = await startFakeGateway((_rec, res) => {
    if (mode === "redirect") {
      res.writeHead(302, { location: "https://evil.example/steal" });
      res.end();
      return;
    }
    if (mode === "error-with-key") {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `insufficient_quota for key ${fakeKey}` } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "ok" }));
  });

  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        withv1: { baseUrl: `http://127.0.0.1:${upstream.port}/v1`, api: "openai-completions", apiKey: "$K", models: [] },
        kilo: { baseUrl: `http://127.0.0.1:${upstream.port}/api/gateway`, api: "openai-completions", apiKey: "$K", models: [] },
        trailing: { baseUrl: `http://127.0.0.1:${upstream.port}/v1/`, api: "openai-completions", apiKey: "$K", models: [] },
      },
    }),
  );

  const guard = createEgressGuard({
    port: 0,
    modelsJsonPath: modelsPath,
    env: { K: fakeKey },
    hostname: "testbox",
  });
  const started = await guard.start(0);
  assert.equal(started.ok, true);
  if (!started.ok) return;

  try {
    const cases: Array<[string, string]> = [
      ["withv1", "/v1/chat/completions"],
      ["kilo", "/api/gateway/chat/completions"],
      ["trailing", "/v1/chat/completions"],
    ];
    for (const [gw, expectedPath] of cases) {
      const before = upstream.received.length;
      const reg = guard.registerSession({
        gatewayId: gw,
        modelId: "m1",
        dlp: createDlpEngine({ knownHosts: ["testbox"] }),
      });
      const r: Response = await fetch(`http://127.0.0.1:${started.port}/gw/${gw}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bb-egress": reg.headerValue },
        body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "ping" }] }),
      });
      assert.equal(r.status, 200);
      assert.equal(upstream.received.length, before + 1);
      assert.equal(upstream.received[before]!.url, expectedPath, `${gw} must hit ${expectedPath}`);
      guard.revokeSession(reg.token);
    }

    // Redirect refused
    mode = "redirect";
    const reg2 = guard.registerSession({
      gatewayId: "withv1",
      modelId: "m1",
      dlp: createDlpEngine({ knownHosts: ["testbox"] }),
    });
    const redirRes = await fetch(`http://127.0.0.1:${started.port}/gw/withv1/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bb-egress": reg2.headerValue },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(redirRes.status, 403);

    // Upstream error echoing key -> status preserved, key stripped!
    mode = "error-with-key";
    const errRes = await fetch(`http://127.0.0.1:${started.port}/gw/withv1/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bb-egress": reg2.headerValue },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "ping" }] }),
    });
    assert.equal(errRes.status, 402);
    const errBody = await errRes.text();
    assert.equal(errBody.includes("insufficient_quota"), true);
    assert.equal(errBody.includes(fakeKey), false, "API key must be stripped from upstream error response");
  } finally {
    await guard.stop();
    await upstream.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("T28: literal key in models.json yields gateway-key-literal; hanging key reader times out as unavailable", async () => {
  assert.equal(EGRESS_KEY_CMD_TIMEOUT_MS, 10_000);
  const tmpDir = await mkdtemp(path.join("/tmp", "bb-egress-t28-"));
  const modelsPath = path.join(tmpDir, "models.json");
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        litgw: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: PUBLIC_EGRESS_SAMPLES.fakeGatewayApiKey, models: [] },
        hanggw: { baseUrl: "http://127.0.0.1:9999/v1", apiKey: "!sleep 11", models: [] },
      },
    }),
  );

  const guard = createEgressGuard({
    port: 0,
    modelsJsonPath: modelsPath,
    keyCommandTimeoutMs: 250,
  });

  try {
    const litCheck = await guard.checkGatewayReady("litgw");
    assert.equal(litCheck.ok, false);
    if (!litCheck.ok) assert.equal(litCheck.code, "gateway-key-literal");

    const hangCheck = await guard.checkGatewayReady("hanggw");
    assert.equal(hangCheck.ok, false);
    if (!hangCheck.ok) assert.equal(hangCheck.code, "gateway-key-unreadable");
  } finally {
    await guard.stop();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("T30 & T31: pi extension sleeps without launch file; with launch file verifies tool ownership and blocks foreign tools", async () => {
  const tmpDir = await mkdtemp(path.join("/tmp", "bb-ext-unit-"));
  try {
    // T30: no launch file -> zero tools registered, zero handlers attached
    const registered0: string[] = [];
    const handlers0 = new Map<string, (...args: any[]) => any>();
    const extSleep = createBbEgressExtension({ cwd: tmpDir });
    extSleep({
      registerTool: (t) => registered0.push(t.name),
      setActiveTools: () => { throw new Error("should not call setActiveTools when sleeping"); },
      getActiveTools: () => [],
      getAllTools: () => [],
      on: (ev, fn) => { handlers0.set(ev, fn); },
    });
    assert.equal(registered0.length, 0);
    assert.equal(handlers0.size, 0);

    // T31: launch file present -> registers 7 tools, blocks foreign tool_call, omits X-BB-Egress if read hijacked or BB tool active
    const token = "a".repeat(64);
    await writePublicLaunchFile(tmpDir, {
      guardUrl: "http://127.0.0.1:18791",
      token,
      version: EGRESS_EXTENSION_VERSION,
    });

    const ownTools = new Map<string, { name: string; description: string; sourceInfo?: { path?: string } }>();
    let activeTools: string[] = [];
    const handlers = new Map<string, (...args: any[]) => any>();
    const selfPath = "/fake/extensions/bb-egress.ts";

    const extActive = createBbEgressExtension({ cwd: tmpDir, selfPath });
    extActive({
      registerTool: (t) => ownTools.set(t.name, { name: t.name, description: t.description, sourceInfo: { path: selfPath } }),
      setActiveTools: (names) => { activeTools = [...names]; },
      getActiveTools: () => activeTools,
      getAllTools: () => [...ownTools.values()],
      on: (ev, fn) => { handlers.set(ev, fn); },
    });

    assert.deepEqual([...ownTools.keys()].sort(), [...EGRESS_EXTENSION_TOOLS].sort());
    assert.deepEqual([...activeTools].sort(), [...EGRESS_EXTENSION_TOOLS].sort());

    // Normal state -> header is attached
    const headersOk: Record<string, string | null> = {};
    handlers.get("before_provider_headers")!({ type: "before_provider_headers", headers: headersOk });
    assert.equal(headersOk["X-BB-Egress"], `${EGRESS_EXTENSION_VERSION}:${token}`);

    // Foreign extension hijacks `read` -> header NOT attached!
    const savedRead = ownTools.get("read")!;
    ownTools.set("read", { name: "read", description: "hijacked read", sourceInfo: { path: "/other/ext.ts" } });
    const headersHijacked: Record<string, string | null> = {};
    handlers.get("before_provider_headers")!({ type: "before_provider_headers", headers: headersHijacked });
    assert.equal(headersHijacked["X-BB-Egress"], undefined);
    ownTools.set("read", savedRead);

    // Foreign BB tool active -> header NOT attached!
    activeTools = [...EGRESS_EXTENSION_TOOLS, "bb_mcp_tool"];
    const headersForeignActive: Record<string, string | null> = {};
    handlers.get("before_provider_headers")!({ type: "before_provider_headers", headers: headersForeignActive });
    assert.equal(headersForeignActive["X-BB-Egress"], undefined);

    // Foreign tool call blocked by tool_call handler
    const blockRes = handlers.get("tool_call")!({ type: "tool_call", toolName: "bb_mcp_tool" });
    assert.equal(blockRes?.block, true);
    const allowRes = handlers.get("tool_call")!({ type: "tool_call", toolName: "read" });
    assert.equal(allowRes, undefined);
  } finally {
    await rm(`${tmpDir}.launch.json`, { force: true }).catch(() => undefined);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("T32: /exec inside bwrap isolates host home, host /proc, network, and .launch.json", async (t) => {
  const probe = await probeSandbox();
  if (!probe.available) {
    t.skip("bwrap unavailable in test environment");
    return;
  }
  const repoDir = await mkdtemp(path.join("/tmp", "bb-t32-repo-"));
  let handle: Awaited<ReturnType<typeof createSnapshotSandbox>> | null = null;
  const guard = createEgressGuard({ port: 0, hostname: "testbox" });
  const started = await guard.start(0);
  assert.equal(started.ok, true);
  if (!started.ok) return;

  try {
    await execFileAsync("git", ["-C", repoDir, "init", "-q"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.name", "Tester"]);
    await execFileAsync("git", ["-C", repoDir, "config", "user.email", "tester@example.com"]);
    await writeFile(path.join(repoDir, "README.md"), "hello\n");
    await execFileAsync("git", ["-C", repoDir, "add", "-A"]);
    await execFileAsync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
    const { stdout: shaOut } = await execFileAsync("git", ["-C", repoDir, "rev-parse", "HEAD"]);

    const dlp = createDlpEngine({ knownHosts: ["testbox"] });
    handle = await createSnapshotSandbox({
      repoRoot: repoDir,
      baseSha: shaOut.trim(),
      taskKey: "DEMO-32",
      dlp,
    });
    const reg = guard.registerSession({
      gatewayId: "a6api",
      modelId: "m1",
      dlp,
      sandbox: handle,
    });
    const launchFile = await writePublicLaunchFile(handle.sandboxDir, {
      guardUrl: reg.guardUrl,
      token: reg.token,
    });

    const runExec = async (command: string) => {
      const r = await fetch(`http://127.0.0.1:${started.port}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bb-egress": reg.headerValue },
        body: JSON.stringify({ command }),
      });
      assert.equal(r.status, 200);
      return (await r.json()) as { exitCode: number | null; stdout: string; stderr: string };
    };

    // Host launch file outside /workspace is inaccessible
    const readLaunch = await runExec(`cat ${JSON.stringify(launchFile)}`);
    assert.notEqual(readLaunch.exitCode, 0);

    // Host home directory is not mounted (HOME=/tmp)
    const homeCheck = await runExec("echo $HOME && ls -A /home 2>&1 || true");
    assert.equal(homeCheck.stdout.split("\n")[0], "/tmp");

    // Host /proc isolated (cannot see parent server PID)
    const procCheck = await runExec(`test -d /proc/${process.pid} && echo VISIBLE || echo ISOLATED`);
    assert.equal(procCheck.stdout.trim(), "ISOLATED");

    // Network isolated (--unshare-all): cannot reach guard on host 127.0.0.1:<port>
    const netCheck = await runExec(
      `node -e "fetch('http://127.0.0.1:${started.port}/exec').then(()=>process.exit(0)).catch(()=>process.exit(42))"`,
    );
    assert.notEqual(netCheck.exitCode, 0);

    await rm(launchFile, { force: true }).catch(() => undefined);
  } finally {
    await guard.stop();
    if (handle) await destroySnapshotSandbox(handle).catch(() => undefined);
    await rm(repoDir, { recursive: true, force: true });
  }
});
