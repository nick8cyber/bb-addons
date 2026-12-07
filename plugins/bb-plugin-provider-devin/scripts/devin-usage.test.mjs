// node --test scripts/devin-usage.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  cleanDevinModelLabel,
  decodeGetUserStatusResponseProto,
  encodeGetUserStatusRequestProto,
  fetchDevinUserStatus,
  normalizeDevinUserStatus,
  parseConnectErrorResponse,
  parseDevinCredentialsToml,
  readDevinAccount,
  readDevinUsage,
  resolveDevinCredentialsPath,
  sanitizeErrorMessage,
} from "../src/devin-usage.mjs";
import { devinUsageSourceRpcContract, registerDevinUsageSource } from "../server.ts";

// Extract exact live providerUsageWindowSchema / providerUsageSchema / providerUsageResultSchema
// from the vendored ACP bridge so D5 and D7 validate against @get-bb/plugin-sdk@0.6.132 schemas.
function loadBridgeUsageSchemas() {
  const bridgeSrc = readFileSync(new URL("../src/vendor/acp-bridge.js", import.meta.url), "utf8");
  const start = bridgeSrc.indexOf("var providerUsageWindowSchema =");
  assert.ok(start !== -1, "providerUsageWindowSchema not found in acp-bridge.js");
  const end = bridgeSrc.indexOf("var providerInstallationActionKindSchema =", start);
  assert.ok(end !== -1, "end anchor for usage schemas not found in acp-bridge.js");
  const snippet = bridgeSrc.slice(start, end);
  const zMatch = snippet.match(/var providerUsageWindowSchema = (z\d+)\.object/);
  assert.ok(zMatch, "zod identifier not found in acp-bridge.js usage schema snippet");
  const zIdent = zMatch[1];
  // providerHealthResultSchema references providerHealthSchema; only evaluate the usage schemas
  const usageEnd = bridgeSrc.indexOf("var providerHealthResultSchema =", start);
  const usageResultStart = bridgeSrc.indexOf("var providerUsageResultSchema =", usageEnd);
  const usageOnlySnippet =
    bridgeSrc.slice(start, usageEnd) + "\n" + bridgeSrc.slice(usageResultStart, end);
  return new Function(
    zIdent,
    `${usageOnlySnippet}\nreturn { providerUsageWindowSchema, providerUsageSchema, providerUsageResultSchema };`,
  )(z);
}

const { providerUsageWindowSchema, providerUsageSchema, providerUsageResultSchema } =
  loadBridgeUsageSchemas();

// Minimal protobuf wire encoder/decoder helpers for constructing binary fixtures and inspecting requests
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();
function pbVarint(v) {
  let n = typeof v === "bigint" ? v : BigInt(v);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const out = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return new Uint8Array(out);
}
function pbConcat(chunks) {
  let len = 0;
  for (const c of chunks) len += c.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
function pbFieldVarint(field, val) {
  return pbConcat([pbVarint((field << 3) | 0), pbVarint(val)]);
}
function pbFieldBytes(field, payload) {
  return pbConcat([pbVarint((field << 3) | 2), pbVarint(payload.length), payload]);
}
function pbFieldString(field, str) {
  return pbFieldBytes(field, utf8Enc.encode(str));
}
function pbReadVarint(bytes, pos) {
  let val = 0;
  let shift = 0;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    val |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, pos };
    shift += 7;
  }
  throw new Error("truncated varint in proto request");
}
function decodeProtoRequestMetadata(bytes) {
  assert.ok(bytes instanceof Uint8Array, "request body must be Uint8Array");
  const outerTag = pbReadVarint(bytes, 0);
  assert.equal(outerTag.val, 0x0a, "GetUserStatusRequest outer field 1 tag must be 0x0a");
  const outerLen = pbReadVarint(bytes, outerTag.pos);
  assert.equal(outerLen.pos + outerLen.val, bytes.length, "outer length must match request byteLength");
  const fields = new Map();
  let pos = outerLen.pos;
  const end = outerLen.pos + outerLen.val;
  while (pos < end) {
    const tag = pbReadVarint(bytes, pos);
    const fieldNum = tag.val >> 3;
    const wireType = tag.val & 7;
    assert.equal(wireType, 2, `Metadata field ${fieldNum} must have wireType 2`);
    const len = pbReadVarint(bytes, tag.pos);
    fields.set(fieldNum, utf8Dec.decode(bytes.subarray(len.pos, len.pos + len.val)));
    pos = len.pos + len.val;
  }
  return {
    ide_name: fields.get(1),
    extension_version: fields.get(2),
    api_key: fields.get(3),
    locale: fields.get(4),
    os: fields.get(5),
    ide_version: fields.get(7),
    extension_name: fields.get(12),
    fieldNumbers: [...fields.keys()],
  };
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeCredFile(dir, relSegments, content) {
  const full = join(dir, ...relSegments);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, { mode: 0o600 });
  return full;
}

// D1
test("resolveDevinCredentialsPath handles env override, XDG, darwin, win32 and isolates missing override", () => {
  const tmp = makeTempDir("devin-d1-");
  try {
    const home = join(tmp, "home");
    const xdg = join(tmp, "xdg");
    const overrideFile = writeCredFile(tmp, ["override", "credentials.toml"], 'api_key = "k1"\n');
    const xdgFile = writeCredFile(xdg, ["devin", "credentials.toml"], 'api_key = "k2"\n');
    const homeDefaultFile = writeCredFile(home, [".local", "share", "devin", "credentials.toml"], 'api_key = "k3"\n');

    // 1. Env override wins
    assert.equal(
      resolveDevinCredentialsPath({
        env: { BB_DEVIN_CREDENTIALS_PATH: overrideFile, XDG_DATA_HOME: xdg },
        homeDir: home,
        platform: "linux",
      }),
      overrideFile,
    );

    // 2. Missing env override does NOT fall back to home/XDG (strict test isolation)
    assert.equal(
      resolveDevinCredentialsPath({
        env: { BB_DEVIN_CREDENTIALS_PATH: join(tmp, "does-not-exist.toml"), XDG_DATA_HOME: xdg },
        homeDir: home,
        platform: "linux",
      }),
      null,
    );

    // 3. Empty file is ignored
    const emptyFile = writeCredFile(tmp, ["empty", "credentials.toml"], "");
    assert.equal(
      resolveDevinCredentialsPath({
        env: { BB_DEVIN_CREDENTIALS_PATH: emptyFile },
        homeDir: home,
        platform: "linux",
      }),
      null,
    );

    // 4. XDG_DATA_HOME takes precedence over ~/.local/share
    assert.equal(
      resolveDevinCredentialsPath({
        env: { XDG_DATA_HOME: xdg },
        homeDir: home,
        platform: "linux",
      }),
      xdgFile,
    );

    // 5. ~/.local/share fallback when XDG_DATA_HOME unset
    assert.equal(
      resolveDevinCredentialsPath({
        env: {},
        homeDir: home,
        platform: "linux",
      }),
      homeDefaultFile,
    );

    // 6. darwin ~/Library/Application Support/devin/credentials.toml
    const darwinHome = join(tmp, "darwin-home");
    const darwinFile = writeCredFile(
      darwinHome,
      ["Library", "Application Support", "devin", "credentials.toml"],
      'api_key = "kd"\n',
    );
    assert.equal(
      resolveDevinCredentialsPath({
        env: {},
        homeDir: darwinHome,
        platform: "darwin",
      }),
      darwinFile,
    );

    // 7. win32 LOCALAPPDATA and APPDATA
    const winHome = join(tmp, "win-home");
    const localAppData = join(tmp, "local-app-data");
    const appData = join(tmp, "app-data");
    const roamingFile = writeCredFile(appData, ["devin", "credentials.toml"], 'api_key = "kr"\n');
    assert.equal(
      resolveDevinCredentialsPath({
        env: { LOCALAPPDATA: localAppData, APPDATA: appData },
        homeDir: winHome,
        platform: "win32",
      }),
      roamingFile,
    );
    const localFile = writeCredFile(localAppData, ["devin", "credentials.toml"], 'api_key = "kl"\n');
    assert.equal(
      resolveDevinCredentialsPath({
        env: { LOCALAPPDATA: localAppData, APPDATA: appData },
        homeDir: winHome,
        platform: "win32",
      }),
      localFile,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("readDevinUsage returns unauthenticated without network calls on missing file, empty api_key or invalid url", async () => {
  const tmp = makeTempDir("devin-d1-unauth-");
  try {
    let fetchCalls = 0;
    const failFetch = async () => {
      fetchCalls += 1;
      throw new Error("fetch must not be called");
    };

    // Missing file via isolated BB_DEVIN_CREDENTIALS_PATH
    const rMissing = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: join(tmp, "missing.toml") },
      fetch: failFetch,
    });
    assert.deepEqual(rMissing, { supported: true, usage: { status: "unauthenticated" } });

    // Empty api_key
    const emptyKeyFile = writeCredFile(
      tmp,
      ["empty-key.toml"],
      'api_key = ""\napi_server_url = "https://api.example.test"\n',
    );
    const rEmptyKey = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: emptyKeyFile },
      fetch: failFetch,
    });
    assert.deepEqual(rEmptyKey, { supported: true, usage: { status: "unauthenticated" } });

    // Disallowed HTTP non-localhost URL
    const badUrlFile = writeCredFile(
      tmp,
      ["bad-url.toml"],
      'api_key = "secret-key"\napi_server_url = "http://remote.example.test"\n',
    );
    const rBadUrl = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: badUrlFile },
      fetch: failFetch,
    });
    assert.deepEqual(rBadUrl, { supported: true, usage: { status: "unauthenticated" } });

    // Verify parseDevinCredentialsToml handles optional fields and comments
    const parsed = parseDevinCredentialsToml(
      '# comment\napi_key = "tok-1"\napi_server_url = "https://srv.example.test"\ndevin_api_url = "https://devin.example.test"\ndevin_webapp_host = "app.example.test"\norg_id = "org-42"\n',
    );
    assert.deepEqual(parsed, {
      api_key: "tok-1",
      api_server_url: "https://srv.example.test",
      devin_api_url: "https://devin.example.test",
      devin_webapp_host: "app.example.test",
      org_id: "org-42",
    });

    assert.equal(fetchCalls, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// D2
test("Max plan with hideDailyQuota=true emits only Weekly limit", async () => {
  const tmp = makeTempDir("devin-d2-");
  try {
    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      'api_key = "test-api-key-d2"\napi_server_url = "https://api.example.test"\n',
    );
    const resetUnix = 1796601600;
    const result = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      extensionVersion: "3000.12.43",
      platform: "linux",
      fetch: async (url, init) => {
        assert.equal(url, "https://api.example.test/exa.seat_management_pb.SeatManagementService/GetUserStatus");
        assert.equal(init.headers["Connect-Protocol-Version"], "1");
        assert.equal(init.headers["Content-Type"], "application/proto");
        assert.equal(init.headers["Accept"], "application/proto");
        assert.equal(init.headers["Authorization"], "Basic test-api-key-d2");
        const meta = decodeProtoRequestMetadata(init.body);
        assert.equal(meta.ide_name, "chisel");
        assert.equal(meta.extension_version, "3000.12.43");
        assert.equal(meta.api_key, "test-api-key-d2");
        assert.equal(meta.locale, "en");
        assert.equal(meta.os, "linux");
        assert.equal(meta.ide_version, "3000.12.43");
        assert.equal(meta.extension_name, "chisel");
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            userStatus: {
              userId: "usr-max-1",
              email: "dev@example.test",
              planStatus: {
                planInfo: {
                  planName: "max",
                  billingStrategy: "BILLING_STRATEGY_QUOTA",
                  hideDailyQuota: true,
                  hideWeeklyQuota: false,
                  devinInfo: { orgId: "org-max" },
                },
                dailyQuotaRemainingPercent: 100,
                dailyQuotaResetAtUnix: resetUnix,
                weeklyQuotaRemainingPercent: 97,
                weeklyQuotaResetAtUnix: resetUnix,
              },
            },
          }),
        };
      },
    });

    assert.equal(result.supported, true);
    assert.equal(result.usage.status, "ok");
    assert.equal(result.usage.planLabel, "Max");
    assert.deepEqual(result.usage.plan, { id: "max", multiplier: null });
    assert.equal(result.usage.accountEmail, "dev@example.test");
    assert.equal(result.usage.accountKey, "cognition:devin:org-max:usr-max-1");
    assert.equal(result.usage.windows.length, 1);
    assert.deepEqual(result.usage.windows[0], {
      id: "weekly",
      kind: "weekly",
      label: "Weekly limit",
      usedPercent: 3,
      resetsAt: new Date(resetUnix * 1000).toISOString(),
      model: null,
    });
    assert.equal("cost" in result.usage.windows[0], false);
    assert.equal(providerUsageResultSchema.safeParse(result).success, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// D3
test("Pro plan treats omitted dailyQuotaRemainingPercent with reset>0 as usedPercent 100", () => {
  const dailyReset = 1796515200;
  const weeklyReset = 1796947200;
  const usage = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-pro-1",
      teamId: "team-7",
      email: "pro@example.test",
      planStatus: {
        planInfo: {
          planName: "pro",
          billingStrategy: 2,
          hideDailyQuota: false,
          hideWeeklyQuota: false,
        },
        // dailyQuotaRemainingPercent intentionally omitted (Proto3 0% trap)
        dailyQuotaResetAtUnix: dailyReset,
        weeklyQuotaRemainingPercent: 50,
        weeklyQuotaResetAtUnix: weeklyReset,
      },
    },
  });

  assert.equal(usage.status, "ok");
  assert.equal(usage.planLabel, "Pro");
  assert.equal(usage.accountKey, "cognition:devin:team-7:usr-pro-1");
  assert.equal(usage.windows.length, 2);
  assert.equal(usage.windows[0].id, "daily");
  assert.equal(usage.windows[0].label, "Daily limit");
  assert.equal(usage.windows[0].usedPercent, 100);
  assert.equal(usage.windows[0].resetsAt, new Date(dailyReset * 1000).toISOString());
  assert.equal(usage.windows[1].id, "weekly");
  assert.equal(usage.windows[1].label, "Weekly limit");
  assert.equal(usage.windows[1].usedPercent, 50);
  assert.equal(usage.windows[1].resetsAt, new Date(weeklyReset * 1000).toISOString());
  assert.equal(providerUsageSchema.safeParse(usage).success, true);
});

// D4 (1): Binary application/proto request & response decoding (no 415 fallback)
test("binary application/proto request decodes UserStatus and preserves uint64::MAX without 415 fallback", async () => {
  const tmp = makeTempDir("devin-d4-proto-");
  try {
    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      'api_key = "proto-key-1"\napi_server_url = "http://127.0.0.1:18080"\n',
    );
    const weeklyReset = 1797000000;
    const planEndSec = 1798000000;

    // Build binary GetUserStatusResponse
    const devinInfoBytes = pbFieldString(4, "org-proto-1");
    const planInfoBytes = pbConcat([
      pbFieldString(2, "Max"),
      pbFieldVarint(9, 18446744073709551615n),
      pbFieldBytes(33, devinInfoBytes),
      pbFieldVarint(35, 2),
      pbFieldVarint(36, 1), // hideDailyQuota = true
      pbFieldVarint(37, 0), // hideWeeklyQuota = false
    ]);
    const planEndBytes = pbFieldVarint(1, planEndSec);
    const planStatusBytes = pbConcat([
      pbFieldBytes(1, planInfoBytes),
      pbFieldBytes(3, planEndBytes),
      pbFieldVarint(15, 80), // weeklyQuotaRemainingPercent = 80 -> used 20
      pbFieldVarint(18, weeklyReset),
    ]);
    const userStatusBytes = pbConcat([
      pbFieldString(5, "team-ignored-by-org"),
      pbFieldString(7, "proto@example.test"),
      pbFieldBytes(13, planStatusBytes),
      pbFieldString(36, "usr-proto-9"),
    ]);
    const responseBytes = pbFieldBytes(1, userStatusBytes);

    const calls = [];
    const result = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      extensionVersion: "3000.12.99",
      platform: "linux",
      fetch: async (_url, init) => {
        calls.push({
          contentType: init.headers["Content-Type"],
          accept: init.headers["Accept"],
          authorization: init.headers["Authorization"],
          body: init.body,
        });
        assert.ok(init.body instanceof Uint8Array);
        const expectedReq = encodeGetUserStatusRequestProto({
          ideName: "chisel",
          extensionVersion: "3000.12.99",
          apiKey: "proto-key-1",
          locale: "en",
          os: "linux",
          ideVersion: "3000.12.99",
          extensionName: "chisel",
        });
        assert.deepEqual(init.body, expectedReq);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/proto" }),
          arrayBuffer: async () => responseBytes.buffer.slice(responseBytes.byteOffset, responseBytes.byteOffset + responseBytes.byteLength),
        };
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].contentType, "application/proto");
    assert.equal(calls[0].accept, "application/proto");
    assert.equal(calls[0].authorization, "Basic proto-key-1");
    assert.equal(result.usage.status, "ok");
    assert.equal(result.usage.accountKey, "cognition:devin:org-proto-1:usr-proto-9");
    assert.equal(result.usage.planLabel, "Max");
    assert.equal(result.usage.accountEmail, "proto@example.test");
    assert.equal(result.usage.windows.length, 1);
    assert.equal(result.usage.windows[0].label, "Weekly limit");
    assert.equal(result.usage.windows[0].usedPercent, 20);
    assert.equal(result.usage.windows[0].resetsAt, new Date(weeklyReset * 1000).toISOString());

    // Also test direct decodeGetUserStatusResponseProto preserves uint64::MAX without precision loss
    const decoded = decodeGetUserStatusResponseProto(responseBytes);
    assert.equal(decoded.userStatus.planStatus.planInfo.monthlyPromptCredits, "18446744073709551615");
    assert.equal(decoded.userStatus.planStatus.planInfo.hideDailyQuota, true);

    // HTTP 415 does NOT issue a second fallback request
    let calls415 = 0;
    const res415 = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      extensionVersion: "3000.12.99",
      fetch: async () => {
        calls415 += 1;
        return {
          ok: false,
          status: 415,
          headers: new Headers({ "content-type": "application/json" }),
          text: async () => '{"code":"unimplemented","message":"unsupported media type"}',
        };
      },
    });
    assert.equal(calls415, 1);
    assert.equal(res415.usage.status, "error");
    assert.equal(res415.usage.message, "Devin usage request failed (HTTP 415: unimplemented unsupported media type).");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// D4 (2): Direct application/proto response without second request
test("direct application/proto response decodes without second request", async () => {
  const tmp = makeTempDir("devin-d4-direct-");
  try {
    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      'api_key = "proto-direct-key"\napi_server_url = "http://localhost:18081"\n',
    );
    const dailyReset = 1796515200;
    const weeklyReset = 1796947200;
    const planInfoBytes = pbConcat([
      pbFieldString(2, "Pro"),
      pbFieldVarint(35, 2),
      pbFieldVarint(36, 0),
      pbFieldVarint(37, 0),
    ]);
    const planStatusBytes = pbConcat([
      pbFieldBytes(1, planInfoBytes),
      pbFieldVarint(14, 40), // daily remaining 40 -> used 60
      pbFieldVarint(15, 75), // weekly remaining 75 -> used 25
      pbFieldVarint(17, dailyReset),
      pbFieldVarint(18, weeklyReset),
    ]);
    const userStatusBytes = pbConcat([
      pbFieldString(7, "direct@example.test"),
      pbFieldBytes(13, planStatusBytes),
      pbFieldString(36, "usr-direct-2"),
    ]);
    const responseBytes = pbFieldBytes(1, userStatusBytes);

    let fetchCount = 0;
    const result = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async (_url, init) => {
        fetchCount += 1;
        assert.equal(init.headers["Content-Type"], "application/proto");
        assert.equal(init.headers["Accept"], "application/proto");
        assert.equal(init.headers["Authorization"], "Basic proto-direct-key");
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/proto; charset=utf-8" }),
          arrayBuffer: async () => responseBytes.buffer.slice(responseBytes.byteOffset, responseBytes.byteOffset + responseBytes.byteLength),
        };
      },
    });

    assert.equal(fetchCount, 1);
    assert.equal(result.usage.status, "ok");
    assert.equal(result.usage.accountKey, "cognition:devin:personal:usr-direct-2");
    assert.equal(result.usage.planLabel, "Pro");
    assert.equal(result.usage.windows.length, 2);
    assert.equal(result.usage.windows[0].label, "Daily limit");
    assert.equal(result.usage.windows[0].usedPercent, 60);
    assert.equal(result.usage.windows[1].label, "Weekly limit");
    assert.equal(result.usage.windows[1].usedPercent, 25);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// D5
test("sentinel limits create no windows while finite billing, ACU, top-up and credit fallback windows pass schema", () => {
  // 1. Sentinel values (uint64::MAX string, BigInt, -1, >= MAX_SAFE_INTEGER) + overageBalanceMicros + whitespace planName
  const sentinelUsage = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-sent-1",
      email: "sentinel@example.test",
      planStatus: {
        planInfo: {
          planName: "   ",
          monthlyPromptCredits: "18446744073709551615",
          monthlyFlowCredits: 18446744073709551615n,
        },
        dollarsLimit: -1,
        acuLimit: Number.MAX_SAFE_INTEGER,
        topUpStatus: {
          topUpEnabled: true,
          monthlyTopUpAmount: "18446744073709551615",
          topUpSpent: 50,
        },
        overageBalanceMicros: 5000000,
      },
    },
  });
  assert.equal(sentinelUsage.planLabel, null);
  assert.equal(sentinelUsage.plan, null);
  assert.deepEqual(sentinelUsage.windows, []);
  assert.equal(providerUsageSchema.safeParse(sentinelUsage).success, true);

  // 2. Finite dollarsLimit (with cost) + topUpStatus + planEnd as ISO string
  const isoEnd = "2026-12-31T23:59:59.000Z";
  const billingUsage = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-bill-1",
      planStatus: {
        planInfo: { planName: "Teams" },
        planEnd: isoEnd,
        dollarsLimit: 100,
        dollarsConsumed: 37.5,
        topUpStatus: {
          topUpEnabled: true,
          monthlyTopUpAmount: 50,
          topUpSpent: 20,
        },
        overageBalanceMicros: 999999,
      },
    },
  });
  assert.equal(billingUsage.planLabel, "Teams");
  assert.equal(billingUsage.windows.length, 2);
  assert.deepEqual(billingUsage.windows[0], {
    id: "billing-cycle",
    kind: "custom",
    label: "Billing cycle",
    usedPercent: 38,
    resetsAt: isoEnd,
    model: null,
    cost: { usedUsdCents: 3750, limitUsdCents: 10000 },
  });
  assert.deepEqual(billingUsage.windows[1], {
    id: "extra-usage",
    kind: "custom",
    label: "Extra usage",
    usedPercent: 40,
    resetsAt: isoEnd,
    model: null,
  });
  assert.equal("cost" in billingUsage.windows[1], false);
  for (const w of billingUsage.windows) {
    assert.equal(providerUsageWindowSchema.safeParse(w).success, true);
  }
  assert.equal(providerUsageSchema.safeParse(billingUsage).success, true);

  // 3. Finite acuLimit with planEnd as { seconds } object (no cost key)
  const planEndSec = 1798761600;
  const acuUsage = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-acu-1",
      planStatus: {
        planInfo: { planName: "enterprise" },
        planEnd: { seconds: planEndSec },
        acuLimit: 200,
        acuConsumed: 50,
      },
    },
  });
  assert.equal(acuUsage.planLabel, "Enterprise");
  assert.equal(acuUsage.windows.length, 1);
  assert.deepEqual(acuUsage.windows[0], {
    id: "acu-limit",
    kind: "custom",
    label: "ACU limit",
    usedPercent: 25,
    resetsAt: new Date(planEndSec * 1000).toISOString(),
    model: null,
  });
  assert.equal("cost" in acuUsage.windows[0], false);
  assert.equal(providerUsageWindowSchema.safeParse(acuUsage.windows[0]).success, true);

  // 4. Credit fallback activates ONLY when windows.length === 0
  const creditFallback = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-cred-1",
      planStatus: {
        planInfo: {
          planName: "free",
          monthlyPromptCredits: 500,
          monthlyFlowCredits: 1000,
        },
        usedPromptCredits: 125,
        usedFlowCredits: 250,
        planEnd: isoEnd,
      },
    },
  });
  assert.equal(creditFallback.windows.length, 2);
  assert.equal(creditFallback.windows[0].id, "prompt-credits");
  assert.equal(creditFallback.windows[0].label, "Prompt credits");
  assert.equal(creditFallback.windows[0].usedPercent, 25);
  assert.equal("cost" in creditFallback.windows[0], false);
  assert.equal(creditFallback.windows[1].id, "flow-credits");
  assert.equal(creditFallback.windows[1].label, "Flow credits");
  assert.equal(creditFallback.windows[1].usedPercent, 25);
  assert.equal(providerUsageSchema.safeParse(creditFallback).success, true);

  // When quota windows exist, credit fallback does NOT trigger
  const noFallbackWhenWindowsExist = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-cred-2",
      planStatus: {
        planInfo: {
          planName: "pro",
          monthlyPromptCredits: 500,
          monthlyFlowCredits: 1000,
          billingStrategy: 2,
        },
        weeklyQuotaRemainingPercent: 90,
        weeklyQuotaResetAtUnix: 1796947200,
      },
    },
  });
  assert.equal(noFallbackWhenWindowsExist.windows.length, 1);
  assert.equal(noFallbackWhenWindowsExist.windows[0].id, "weekly");
});

// D6
test("model windows strip Medium from SWE-2.1 in label and model", () => {
  assert.equal(cleanDevinModelLabel("SWE-2.1 Medium"), "SWE-2.1");
  assert.equal(cleanDevinModelLabel("swe-2.1  medium"), "SWE-2.1");
  assert.equal(cleanDevinModelLabel("Claude Sonnet"), "Claude Sonnet");

  const usage = normalizeDevinUserStatus({
    userStatus: {
      userId: "usr-mod-1",
      planStatus: {
        planInfo: { planName: "Max", hideDailyQuota: true, hideWeeklyQuota: true },
        modelQuotas: [
          {
            modelName: "SWE-2.1 Medium",
            dailyQuotaRemainingPercent: 70,
            dailyQuotaResetAtUnix: 1796515200,
            weeklyQuotaRemainingPercent: 85,
            weeklyQuotaResetAtUnix: 1796947200,
          },
          {
            modelName: "Hidden Model",
            hideQuota: true,
            weeklyQuotaRemainingPercent: 10,
          },
        ],
      },
    },
  });

  assert.equal(usage.windows.length, 2);
  assert.equal(usage.windows[0].id, "model:daily:swe-2-1");
  assert.equal(usage.windows[0].kind, "daily");
  assert.equal(usage.windows[0].label, "Daily · SWE-2.1");
  assert.equal(usage.windows[0].model, "SWE-2.1");
  assert.equal(usage.windows[0].usedPercent, 30);

  assert.equal(usage.windows[1].id, "model:weekly:swe-2-1");
  assert.equal(usage.windows[1].kind, "weekly");
  assert.equal(usage.windows[1].label, "Weekly · SWE-2.1");
  assert.equal(usage.windows[1].model, "SWE-2.1");
  assert.equal(usage.windows[1].usedPercent, 15);

  for (const w of usage.windows) {
    assert.doesNotMatch(w.label, /Medium/i);
    assert.doesNotMatch(w.model ?? "", /Medium/i);
    assert.equal(providerUsageWindowSchema.safeParse(w).success, true);
  }
});

// D7
test("HTTP 401/403 returns expired, 500/timeout sanitizes api_key, invalid email becomes null and passes acp-bridge schema", async () => {
  const tmp = makeTempDir("devin-d7-");
  try {
    const secretKey = "devin-super-secret-api-key-999";
    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      `api_key = "${secretKey}"\napi_server_url = "https://api.example.test"\n`,
    );

    // 401 -> expired
    const r401 = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({ ok: false, status: 401, headers: new Headers() }),
    });
    assert.deepEqual(r401, { supported: true, usage: { status: "expired" } });
    assert.equal(providerUsageResultSchema.safeParse(r401).success, true);

    // 403 -> expired
    const r403 = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({ ok: false, status: 403, headers: new Headers() }),
    });
    assert.deepEqual(r403, { supported: true, usage: { status: "expired" } });

    // Connect unauthenticated error body -> expired
    const rConnUnauth = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ code: "unauthenticated", message: "bad token" }),
      }),
    });
    assert.deepEqual(rConnUnauth, { supported: true, usage: { status: "expired" } });

    // 500 -> error with no api_key leak
    const r500 = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 500,
        headers: new Headers({ "content-type": "text/plain" }),
        text: async () => `Internal error for ${secretKey}`,
      }),
    });
    assert.equal(r500.usage.status, "error");
    assert.equal(r500.usage.planLabel, null);
    assert.equal(r500.usage.accountEmail, null);
    assert.equal(r500.usage.message.includes(secretKey), false);
    assert.equal(providerUsageResultSchema.safeParse(r500).success, true);

    // Network/timeout error containing api_key and query params -> sanitized
    const rTimeout = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => {
        throw new Error(`Request timeout https://api.example.test/status?token=${secretKey} api_key=${secretKey}`);
      },
    });
    assert.equal(rTimeout.usage.status, "error");
    assert.equal(rTimeout.usage.message.includes(secretKey), false);
    assert.equal(rTimeout.usage.message.includes("?token="), false);
    assert.equal(providerUsageResultSchema.safeParse(rTimeout).success, true);

    // Response missing userStatus -> error
    const rNoUserStatus = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({}),
      }),
    });
    assert.equal(rNoUserStatus.usage.status, "error");
    assert.equal(providerUsageResultSchema.safeParse(rNoUserStatus).success, true);

    // Invalid and empty email -> accountEmail: null and passes acp-bridge providerUsageSchema
    const rBadEmail = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({
          userStatus: {
            userId: "usr-em-1",
            email: "not-a-valid-email",
            planStatus: {
              planInfo: { planName: "Pro", billingStrategy: 2 },
              weeklyQuotaRemainingPercent: 80,
              weeklyQuotaResetAtUnix: 1796947200,
            },
          },
        }),
      }),
    });
    assert.equal(rBadEmail.usage.status, "ok");
    assert.equal(rBadEmail.usage.accountEmail, null);
    assert.equal(providerUsageResultSchema.safeParse(rBadEmail).success, true);

    // Missing userId -> accountKey: null (never uses primary_org_id or api_url)
    const rNoUserId = normalizeDevinUserStatus({
      userStatus: {
        email: "",
        primary_org_id: "shared-org",
        api_url: "https://shared.example.test",
        planStatus: { planInfo: { planName: "Free" } },
      },
    });
    assert.equal(rNoUserId.accountKey, null);
    assert.equal(rNoUserId.accountEmail, null);
    assert.equal(providerUsageSchema.safeParse(rNoUserId).success, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// D7a (unit half)
test("readDevinAccount checks credentials locally without fetch and never leaks api_key", async () => {
  const tmp = makeTempDir("devin-d7a-");
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = async () => {
    fetchCalled = true;
    throw new Error("readDevinAccount must never call fetch");
  };
  try {
    const secretKey = "local-only-secret-key-xyz";
    const validPath = writeCredFile(
      tmp,
      ["valid.toml"],
      `api_key = "${secretKey}"\napi_server_url = "https://api.example.test"\n`,
    );
    const accValid = await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: validPath } });
    assert.deepEqual(accValid, { email: null });
    assert.equal(JSON.stringify(accValid).includes(secretKey), false);

    const invalidUrlPath = writeCredFile(
      tmp,
      ["invalid-url.toml"],
      `api_key = "${secretKey}"\napi_server_url = "http://not-localhost.example.test"\n`,
    );
    assert.equal(await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: invalidUrlPath } }), null);

    assert.equal(
      await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: join(tmp, "absent.toml") } }),
      null,
    );
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmp, { recursive: true, force: true });
  }
});

// D8
test("registerDevinUsageSource lists resources without network, polls via system.usageLimits, caches ok 60s, deduplicates in-flight, handles disconnected and removed hosts and satisfies devinUsageSourceRpcContract", async () => {
  let nowMs = 1_700_000_000_000;
  let hosts = [
    { id: "host-a", name: "Main", status: "connected", type: "persistent" },
    { id: "host-b", name: "Worker", status: "disconnected", type: "persistent" },
    { id: "host-c", name: "Secondary", status: "connected", type: "persistent" },
  ];

  const providersByHost = {
    "host-a": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
    "host-b": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
    "host-c": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "" }],
  };

  let usageLimitsCalls = 0;
  let releasePendingPoll = null;
  let nextLimitPayload = {
    "acp-devin": {
      status: "ok",
      accountKey: "cognition:devin:org-1:usr-1",
      accountEmail: "dev@example.test",
      planLabel: "Max",
      plan: { id: "max", multiplier: null },
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly limit",
          usedPercent: 12,
          resetsAt: "2026-12-10T00:00:00.000Z",
          model: null,
        },
        {
          id: "model:daily:swe-2-1",
          kind: "daily",
          label: "Daily · SWE-2.1",
          usedPercent: 30,
          resetsAt: "2026-12-07T00:00:00.000Z",
          model: "SWE-2.1",
        },
      ],
    },
  };

  let registeredContract = null;
  let registeredHandlers = null;
  let registeredOptions = null;

  const mockBb = {
    rpc: {
      register(contract, handlers, options) {
        registeredContract = contract;
        registeredHandlers = handlers;
        registeredOptions = options;
      },
    },
    sdk: {
      hosts: {
        list: async () => hosts,
      },
      providers: {
        list: async ({ hostId, capability }) => {
          assert.equal(capability, "usage");
          return providersByHost[hostId] ?? [];
        },
      },
      system: {
        usageLimits: async ({ hostId, providerId, refresh }) => {
          usageLimitsCalls += 1;
          assert.equal(providerId, "acp-devin");
          assert.equal(typeof refresh, "boolean");
          if (releasePendingPoll) {
            await releasePendingPoll;
          }
          assert.equal(hostId, "host-a");
          return nextLimitPayload;
        },
      },
    },
  };

  registerDevinUsageSource(mockBb, { now: () => nowMs, cacheTtlMs: 60_000 });
  assert.equal(registeredContract, devinUsageSourceRpcContract);
  assert.equal(registeredOptions?.experimental_discoverable, true);

  const listHandler = registeredHandlers["provider-usage.v1.listResources"];
  const getHandler = registeredHandlers["provider-usage.v1.getResource"];

  // 1. listResources makes no usageLimits calls, skips unobserved disconnected host-b, and satisfies contract
  const listed = await listHandler({});
  assert.equal(usageLimitsCalls, 0);
  const parsedList = devinUsageSourceRpcContract["provider-usage.v1.listResources"].output.parse(listed);
  assert.equal(parsedList.label, undefined);
  assert.equal(parsedList.resources.length, 2);
  assert.deepEqual(parsedList.resources[0], {
    id: "host-a:acp-devin",
    providerId: "acp-devin",
    label: "Devin",
    accountKey: null,
    scope: { kind: "host", hostId: "host-a", hostName: "Main" },
  });
  assert.equal(parsedList.resources[1].id, "host-c:acp-devin");
  assert.equal(parsedList.resources[1].label, "Devin"); // fallback when displayName empty on connected host

  // 2. Parallel getResource calls deduplicate in-flight
  let resolveGate;
  releasePendingPoll = new Promise((r) => {
    resolveGate = r;
  });
  const p1 = getHandler({ resourceId: "host-a:acp-devin", refresh: false });
  const p2 = getHandler({ resourceId: "host-a:acp-devin", refresh: false });
  resolveGate();
  releasePendingPoll = null;
  const [m1, m2] = await Promise.all([p1, p2]);
  assert.equal(usageLimitsCalls, 1);
  assert.deepEqual(m1, m2);
  const parsedM1 = devinUsageSourceRpcContract["provider-usage.v1.getResource"].output.parse(m1);
  assert.equal(parsedM1.accountKey, "cognition:devin:org-1:usr-1");
  assert.equal(parsedM1.observedAt, nowMs);
  assert.equal(parsedM1.usage.status, "ok");
  assert.equal(parsedM1.usage.windows[0].id, "weekly");
  assert.equal(parsedM1.usage.windows[0].cost, null);
  assert.equal(parsedM1.usage.windows[0].model, null);
  assert.equal(parsedM1.usage.windows[1].id, "model:daily:swe-2-1");
  assert.equal(parsedM1.usage.windows[1].model, "SWE-2.1");

  // listResources now reflects last known accountKey
  const listedAfter = await listHandler({});
  assert.equal(listedAfter.resources[0].accountKey, "cognition:devin:org-1:usr-1");

  // 3. Cached for 60s when refresh: false
  nowMs += 30_000;
  const mCached = await getHandler({ resourceId: "host-a:acp-devin", refresh: false });
  assert.equal(usageLimitsCalls, 1);
  assert.equal(mCached.observedAt, 1_700_000_000_000);

  // 4. refresh: true bypasses cache
  nowMs += 5_000;
  const mRefreshed = await getHandler({ resourceId: "host-a:acp-devin", refresh: true });
  assert.equal(usageLimitsCalls, 2);
  assert.equal(mRefreshed.observedAt, nowMs);

  // 5. Cache expires after 60s
  nowMs += 60_001;
  const mAfterTtl = await getHandler({ resourceId: "host-a:acp-devin", refresh: false });
  assert.equal(usageLimitsCalls, 3);
  assert.equal(mAfterTtl.observedAt, nowMs);

  // 6. Disconnected host with prior successful observation returns local status: "error" without calling usageLimits or throwing
  hosts = hosts.map((h) => (h.id === "host-a" ? { ...h, status: "disconnected" } : h));
  const mDisconnected = await getHandler({ resourceId: "host-a:acp-devin", refresh: false });
  assert.equal(usageLimitsCalls, 3);
  const parsedDisc = devinUsageSourceRpcContract["provider-usage.v1.getResource"].output.parse(mDisconnected);
  assert.equal(parsedDisc.usage.status, "error");
  assert.equal(parsedDisc.usage.message, 'Host "Main" is disconnected.');
  assert.equal(parsedDisc.accountKey, "cognition:devin:org-1:usr-1");
  assert.equal(parsedDisc.observedAt, nowMs);

  // 7. Removed host throws "Usage resource no longer exists."
  hosts = hosts.filter((h) => h.id !== "host-a");
  await assert.rejects(
    () => getHandler({ resourceId: "host-a:acp-devin", refresh: false }),
    /Usage resource no longer exists\./,
  );
});

// W1 (PLUG-497)
test("windsurf_api_key fixture yields status ok in readDevinUsage and local account in readDevinAccount", async () => {
  const tmp = makeTempDir("devin-w1-");
  const originalFetch = globalThis.fetch;
  let globalFetchCalls = 0;
  globalThis.fetch = async () => {
    globalFetchCalls += 1;
    throw new Error("unexpected global fetch");
  };
  try {
    const syntheticKey = "fake-windsurf-key-w1-0000";
    const toml = [
      `windsurf_api_key = "${syntheticKey}"`,
      'api_server_url = "https://api.example.test"',
      'devin_webapp_host = "app.example.test"',
      'devin_api_url = "https://devin-api.example.test"',
      'org_id = "org-w1-synthetic"',
      "",
    ].join("\n");

    // 1. parseDevinCredentialsToml normalizes windsurf_api_key into api_key with exact 5-field shape
    const parsed = parseDevinCredentialsToml(toml);
    assert.deepEqual(parsed, {
      api_key: syntheticKey,
      api_server_url: "https://api.example.test",
      devin_api_url: "https://devin-api.example.test",
      devin_webapp_host: "app.example.test",
      org_id: "org-w1-synthetic",
    });
    assert.equal("windsurf_api_key" in parsed, false);

    const credPath = writeCredFile(tmp, ["credentials.toml"], toml);

    // 2. readDevinAccount works strictly locally without fetch and without leaking secret
    const account = await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: credPath } });
    assert.deepEqual(account, { email: null });
    assert.equal(globalFetchCalls, 0);
    assert.equal(JSON.stringify(account).includes(syntheticKey), false);

    // 3. readDevinUsage sends normalized apiKey in proto Metadata.api_key and Authorization Basic header
    const resetUnix = 1797100000;
    let capturedApiKey = null;
    const result = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      extensionVersion: "3000.12.43",
      fetch: async (url, init) => {
        assert.equal(url, "https://api.example.test/exa.seat_management_pb.SeatManagementService/GetUserStatus");
        assert.equal(init.headers["Content-Type"], "application/proto");
        assert.equal(init.headers["Accept"], "application/proto");
        assert.equal(init.headers["Authorization"], `Basic ${syntheticKey}`);
        const meta = decodeProtoRequestMetadata(init.body);
        assert.equal(meta.ide_name, "chisel");
        assert.equal(meta.extension_name, "chisel");
        capturedApiKey = meta.api_key;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            userStatus: {
              userId: "usr-w1-1",
              email: "w1@example.test",
              planStatus: {
                planInfo: {
                  planName: "max",
                  billingStrategy: "BILLING_STRATEGY_QUOTA",
                  hideDailyQuota: true,
                  hideWeeklyQuota: false,
                  devinInfo: { orgId: "org-w1-synthetic" },
                },
                weeklyQuotaRemainingPercent: 88,
                weeklyQuotaResetAtUnix: resetUnix,
              },
            },
          }),
        };
      },
    });

    assert.equal(capturedApiKey, syntheticKey);
    assert.equal(result.supported, true);
    assert.equal(result.usage.status, "ok");
    assert.equal(result.usage.planLabel, "Max");
    assert.equal(result.usage.accountEmail, "w1@example.test");
    assert.equal(result.usage.accountKey, "cognition:devin:org-w1-synthetic:usr-w1-1");
    assert.equal(result.usage.windows.length, 1);
    assert.equal(result.usage.windows[0].id, "weekly");
    assert.equal(result.usage.windows[0].usedPercent, 12);
    assert.equal(providerUsageSchema.safeParse(result.usage).success, true);
    assert.equal(providerUsageResultSchema.safeParse(result).success, true);
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(tmp, { recursive: true, force: true });
  }
});

// W2 (PLUG-497)
test("api_key takes priority over windsurf_api_key regardless of key order and falls back when api_key is empty", async () => {
  const tmp = makeTempDir("devin-w2-");
  try {
    const primaryKey = "fake-primary-api-key-w2-0000";
    const windsurfKey = "fake-windsurf-api-key-w2-1111";
    const okPayload = {
      userStatus: {
        userId: "usr-w2-1",
        planStatus: {
          planInfo: { planName: "Pro", billingStrategy: 2 },
          weeklyQuotaRemainingPercent: 70,
          weeklyQuotaResetAtUnix: 1797200000,
        },
      },
    };

    const makeOkFetch = (sentKeys) => async (_url, init) => {
      assert.equal(init.headers["Content-Type"], "application/proto");
      assert.equal(init.headers["Accept"], "application/proto");
      const meta = decodeProtoRequestMetadata(init.body);
      assert.equal(init.headers["Authorization"], `Basic ${meta.api_key}`);
      sentKeys.push(meta.api_key);
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => okPayload,
      };
    };

    // 1a. Both non-empty: api_key above windsurf_api_key
    const tomlApiFirst = `api_key = "${primaryKey}"\nwindsurf_api_key = "${windsurfKey}"\napi_server_url = "https://api.example.test"\n`;
    assert.equal(parseDevinCredentialsToml(tomlApiFirst).api_key, primaryKey);
    const pathApiFirst = writeCredFile(tmp, ["api-first.toml"], tomlApiFirst);
    assert.deepEqual(await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: pathApiFirst } }), { email: null });
    const keysApiFirst = [];
    const resApiFirst = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: pathApiFirst },
      fetch: makeOkFetch(keysApiFirst),
    });
    assert.equal(resApiFirst.usage.status, "ok");
    assert.deepEqual(keysApiFirst, [primaryKey]);

    // 1b. Both non-empty: windsurf_api_key above api_key (key order must not matter)
    const tomlWsFirst = `windsurf_api_key = "${windsurfKey}"\napi_key = "${primaryKey}"\napi_server_url = "https://api.example.test"\n`;
    assert.equal(parseDevinCredentialsToml(tomlWsFirst).api_key, primaryKey);
    const pathWsFirst = writeCredFile(tmp, ["ws-first.toml"], tomlWsFirst);
    assert.deepEqual(await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: pathWsFirst } }), { email: null });
    const keysWsFirst = [];
    const resWsFirst = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: pathWsFirst },
      fetch: makeOkFetch(keysWsFirst),
    });
    assert.equal(resWsFirst.usage.status, "ok");
    assert.deepEqual(keysWsFirst, [primaryKey]);

    // 1c. Direct fetchDevinUserStatus with both keys -> chooses api_key
    const keysDirectBoth = [];
    const directBoth = await fetchDevinUserStatus(
      { api_key: primaryKey, windsurf_api_key: windsurfKey, api_server_url: "https://api.example.test" },
      { fetch: makeOkFetch(keysDirectBoth) },
    );
    assert.equal(directBoth.kind, "ok");
    assert.deepEqual(keysDirectBoth, [primaryKey]);

    // 2a. Empty or whitespace api_key in TOML -> falls back to windsurf_api_key (both orders)
    const tomlEmptyApiFirst = `api_key = "   "\nwindsurf_api_key = "${windsurfKey}"\napi_server_url = "https://api.example.test"\n`;
    const tomlEmptyApiSecond = `windsurf_api_key = "${windsurfKey}"\napi_key = ""\napi_server_url = "https://api.example.test"\n`;
    assert.equal(parseDevinCredentialsToml(tomlEmptyApiFirst).api_key, windsurfKey);
    assert.equal(parseDevinCredentialsToml(tomlEmptyApiSecond).api_key, windsurfKey);

    const pathEmptyApi = writeCredFile(tmp, ["empty-api.toml"], tomlEmptyApiFirst);
    assert.deepEqual(await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: pathEmptyApi } }), { email: null });
    const keysEmptyApi = [];
    const resEmptyApi = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: pathEmptyApi },
      fetch: makeOkFetch(keysEmptyApi),
    });
    assert.equal(resEmptyApi.usage.status, "ok");
    assert.deepEqual(keysEmptyApi, [windsurfKey]);

    // 2b. Direct fetchDevinUserStatus with only windsurf_api_key
    const keysDirectWsOnly = [];
    const directWsOnly = await fetchDevinUserStatus(
      { windsurf_api_key: windsurfKey, api_server_url: "https://api.example.test" },
      { fetch: makeOkFetch(keysDirectWsOnly) },
    );
    assert.equal(directWsOnly.kind, "ok");
    assert.deepEqual(keysDirectWsOnly, [windsurfKey]);

    // 2c. Direct fetchDevinUserStatus with whitespace api_key + windsurf_api_key
    const keysDirectWsFallback = [];
    const directWsFallback = await fetchDevinUserStatus(
      { api_key: "   ", windsurf_api_key: windsurfKey, api_server_url: "https://api.example.test" },
      { fetch: makeOkFetch(keysDirectWsFallback) },
    );
    assert.equal(directWsFallback.kind, "ok");
    assert.deepEqual(keysDirectWsFallback, [windsurfKey]);

    // 3. Both keys missing or empty/whitespace -> unauthenticated / null without any network calls
    let unexpectedFetchCalls = 0;
    const failFetch = async () => {
      unexpectedFetchCalls += 1;
      throw new Error("fetch must not be called when both keys are absent/empty");
    };

    const tomlBothEmpty = 'api_key = "  "\nwindsurf_api_key = ""\napi_server_url = "https://api.example.test"\n';
    const tomlBothMissing = 'api_server_url = "https://api.example.test"\norg_id = "org-empty"\n';
    assert.equal(parseDevinCredentialsToml(tomlBothEmpty).api_key, null);
    assert.equal(parseDevinCredentialsToml(tomlBothMissing).api_key, null);

    const pathBothEmpty = writeCredFile(tmp, ["both-empty.toml"], tomlBothEmpty);
    assert.equal(await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: pathBothEmpty } }), null);
    assert.deepEqual(
      await readDevinUsage({ env: { BB_DEVIN_CREDENTIALS_PATH: pathBothEmpty }, fetch: failFetch }),
      { supported: true, usage: { status: "unauthenticated" } },
    );

    assert.deepEqual(
      await fetchDevinUserStatus(
        { api_key: "  ", windsurf_api_key: " ", api_server_url: "https://api.example.test" },
        { fetch: failFetch },
      ),
      { kind: "unauthenticated" },
    );
    assert.deepEqual(
      await fetchDevinUserStatus({ api_server_url: "https://api.example.test" }, { fetch: failFetch }),
      { kind: "unauthenticated" },
    );
    assert.equal(unexpectedFetchCalls, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// W3 (PLUG-497)
test("windsurf_api_key secret and key-value fragments are redacted from error messages and readDevinAccount", async () => {
  const tmp = makeTempDir("devin-w3-");
  try {
    const activeSecret = "fake-active-ws-secret-w3-0000";
    const otherWsEq = "fake-other-ws-eq-w3-1111";
    const otherWsColon = "fake-other-ws-colon-w3-2222";
    const otherApiEq = "fake-other-api-eq-w3-3333";
    const otherApiColon = "fake-other-api-colon-w3-4444";
    const allSecrets = [activeSecret, otherWsEq, otherWsColon, otherApiEq, otherApiColon];

    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      `windsurf_api_key = "${activeSecret}"\napi_server_url = "https://api.example.test"\n`,
    );

    // 1. readDevinAccount returns no api_key, windsurf_api_key, or apiKey
    const account = await readDevinAccount({ env: { BB_DEVIN_CREDENTIALS_PATH: credPath } });
    assert.deepEqual(account, { email: null });
    assert.equal("api_key" in account, false);
    assert.equal("windsurf_api_key" in account, false);
    assert.equal("apiKey" in account, false);
    assert.equal(JSON.stringify(account).includes(activeSecret), false);

    // 2. HTTP 500 with body containing active apiKey and other key-value pairs -> none appear in usage.message
    const r500 = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 500,
        headers: new Headers({ "content-type": "text/plain" }),
        text: async () =>
          `err ${activeSecret} windsurf_api_key=${otherWsEq} windsurf_api_key:${otherWsColon} api_key=${otherApiEq} api_key:${otherApiColon}`,
      }),
    });
    assert.equal(r500.usage.status, "error");
    assert.equal(r500.usage.planLabel, null);
    assert.equal(r500.usage.accountEmail, null);
    for (const secret of allSecrets) {
      assert.equal(r500.usage.message.includes(secret), false, `HTTP 500 message must not contain ${secret}`);
    }
    assert.equal(providerUsageResultSchema.safeParse(r500).success, true);

    // 3. Network error with active apiKey and distinct synthetic values for both keys & both separators (= and :)
    const rNet = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => {
        throw new Error(
          `net ${activeSecret} windsurf_api_key=${otherWsEq} windsurf_api_key:${otherWsColon} api_key=${otherApiEq} api_key:${otherApiColon}`,
        );
      },
    });
    assert.equal(rNet.usage.status, "error");
    assert.equal(rNet.usage.planLabel, null);
    assert.equal(rNet.usage.accountEmail, null);
    for (const secret of allSecrets) {
      assert.equal(rNet.usage.message.includes(secret), false, `Network error message must not contain ${secret}`);
    }
    assert.equal(rNet.usage.message.includes("windsurf_api_key=[redacted]"), true);
    assert.equal(rNet.usage.message.includes("api_key=[redacted]"), true);
    assert.equal(
      rNet.usage.message,
      "net [redacted] windsurf_api_key=[redacted] windsurf_api_key=[redacted] api_key=[redacted] api_key=[redacted]",
    );
    assert.equal(providerUsageResultSchema.safeParse(rNet).success, true);

    // 4. Network error with spaced colon, quoted value, URL query and active key paired with windsurf_api_key=
    const rNetExtra = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => {
        throw new Error(
          `fail https://api.example.test/s?k=${activeSecret} windsurf_api_key=${activeSecret} windsurf_api_key: "${otherWsColon}"`,
        );
      },
    });
    assert.equal(rNetExtra.usage.status, "error");
    assert.equal(rNetExtra.usage.message.includes(activeSecret), false);
    assert.equal(rNetExtra.usage.message.includes(otherWsColon), false);
    assert.equal(rNetExtra.usage.message.includes("?k="), false);
    assert.equal(rNetExtra.usage.message.includes("]]"), false);
    assert.equal(
      rNetExtra.usage.message,
      "fail https://api.example.test/s windsurf_api_key=[redacted] windsurf_api_key=[redacted]",
    );
    assert.equal(providerUsageResultSchema.safeParse(rNetExtra).success, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// P1 (PLUG-499)
test("fetchDevinUserStatus always sends binary application/proto with raw Basic auth and decodes both proto and JSON responses", async () => {
  const tmp = makeTempDir("devin-p1-");
  try {
    const syntheticKey = "fake-key-01";
    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      `windsurf_api_key = "${syntheticKey}"\napi_server_url = "https://api.example.test"\n`,
    );
    const weeklyReset = 1797300000;
    const expectedBody = encodeGetUserStatusRequestProto({
      ideName: "chisel",
      extensionVersion: "3000.12.43",
      apiKey: syntheticKey,
      locale: "en",
      os: "linux",
      ideVersion: "3000.12.43",
      extensionName: "chisel",
    });

    // Build binary GetUserStatusResponse
    const planInfoBytes = pbConcat([
      pbFieldString(2, "Pro"),
      pbFieldVarint(35, 2),
      pbFieldVarint(36, 0),
      pbFieldVarint(37, 0),
    ]);
    const planStatusBytes = pbConcat([
      pbFieldBytes(1, planInfoBytes),
      pbFieldVarint(15, 65),
      pbFieldVarint(18, weeklyReset),
    ]);
    const userStatusBytes = pbConcat([
      pbFieldString(7, "p1-proto@example.test"),
      pbFieldBytes(13, planStatusBytes),
      pbFieldString(36, "usr-p1-proto"),
    ]);
    const protoResponseBytes = pbFieldBytes(1, userStatusBytes);

    const assertOutgoingRequest = (url, init) => {
      assert.equal(url, "https://api.example.test/exa.seat_management_pb.SeatManagementService/GetUserStatus");
      assert.equal(init.method, "POST");
      assert.equal(init.headers["Connect-Protocol-Version"], "1");
      assert.equal(init.headers["Content-Type"], "application/proto");
      assert.equal(init.headers["Accept"], "application/proto");
      assert.equal(init.headers["Authorization"], `Basic ${syntheticKey}`);
      assert.ok(init.body instanceof Uint8Array);
      assert.deepEqual(init.body, expectedBody);
    };

    // 1. Binary application/proto response (plain and with charset parameter)
    for (const ct of ["application/proto", "application/proto; charset=utf-8"]) {
      let fetchCalls = 0;
      const resProto = await readDevinUsage({
        env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
        extensionVersion: "3000.12.43",
        platform: "linux",
        fetch: async (url, init) => {
          fetchCalls += 1;
          assertOutgoingRequest(url, init);
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": ct }),
            arrayBuffer: async () =>
              protoResponseBytes.buffer.slice(
                protoResponseBytes.byteOffset,
                protoResponseBytes.byteOffset + protoResponseBytes.byteLength,
              ),
          };
        },
      });
      assert.equal(fetchCalls, 1);
      assert.equal(resProto.supported, true);
      assert.equal(resProto.usage.status, "ok");
      assert.equal(resProto.usage.planLabel, "Pro");
      assert.equal(resProto.usage.accountEmail, "p1-proto@example.test");
      assert.equal(resProto.usage.accountKey, "cognition:devin:personal:usr-p1-proto");
      assert.equal(resProto.usage.windows.length, 1);
      assert.equal(resProto.usage.windows[0].usedPercent, 35);
      assert.equal(providerUsageResultSchema.safeParse(resProto).success, true);
    }

    // 2. JSON response (for compatibility and JSON test stubs)
    let jsonFetchCalls = 0;
    const resJson = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      extensionVersion: "3000.12.43",
      platform: "linux",
      fetch: async (url, init) => {
        jsonFetchCalls += 1;
        assertOutgoingRequest(url, init);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
          json: async () => ({
            userStatus: {
              userId: "usr-p1-json",
              email: "p1-json@example.test",
              planStatus: {
                planInfo: { planName: "max", billingStrategy: 2, hideDailyQuota: true },
                weeklyQuotaRemainingPercent: 90,
                weeklyQuotaResetAtUnix: weeklyReset,
              },
            },
          }),
        };
      },
    });
    assert.equal(jsonFetchCalls, 1);
    assert.equal(resJson.supported, true);
    assert.equal(resJson.usage.status, "ok");
    assert.equal(resJson.usage.planLabel, "Max");
    assert.equal(resJson.usage.accountEmail, "p1-json@example.test");
    assert.equal(resJson.usage.accountKey, "cognition:devin:personal:usr-p1-json");
    assert.equal(resJson.usage.windows.length, 1);
    assert.equal(resJson.usage.windows[0].usedPercent, 10);
    assert.equal(providerUsageResultSchema.safeParse(resJson).success, true);

    // 3. Direct fetchDevinUserStatus on HTTP 415 makes strictly 1 call (no fallback retry)
    let calls415 = 0;
    const fetched415 = await fetchDevinUserStatus(
      { windsurf_api_key: syntheticKey, api_server_url: "https://api.example.test" },
      {
        extensionVersion: "3000.12.43",
        platform: "linux",
        fetch: async (url, init) => {
          calls415 += 1;
          assertOutgoingRequest(url, init);
          return {
            ok: false,
            status: 415,
            headers: new Headers({ "content-type": "application/json" }),
            text: async () => '{"code":"unimplemented","message":"no fallback"}',
          };
        },
      },
    );
    assert.equal(calls415, 1);
    assert.equal(fetched415.kind, "error");
    assert.equal(fetched415.message, "Devin usage request failed (HTTP 415: unimplemented no fallback).");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// P2 (PLUG-499)
test("Authorization Basic header is sent without base64 and sanitizer redacts Basic and Bearer secrets", async () => {
  const tmp = makeTempDir("devin-p2-");
  try {
    const activeKey = "fake-key-01";
    const otherBasicSecret = "fake-basic-other-01";
    const otherBearerSecret = "fake-bearer-other-02";
    const otherWsKey = "fake-ws-other-03";
    const otherApiKey = "fake-api-other-04";
    const allSecrets = [activeKey, otherBasicSecret, otherBearerSecret, otherWsKey, otherApiKey];

    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      `windsurf_api_key = "${activeKey}"\napi_server_url = "https://api.example.test"\n`,
    );

    // 1. Authorization header is literally "Basic " + apiKey without base64
    let capturedAuth = null;
    const okRes = await fetchDevinUserStatus(
      { windsurf_api_key: activeKey, api_server_url: "https://api.example.test" },
      {
        fetch: async (_url, init) => {
          capturedAuth = init.headers["Authorization"];
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              userStatus: { userId: "usr-p2-1", planStatus: { planInfo: { planName: "Free" } } },
            }),
          };
        },
      },
    );
    assert.equal(okRes.kind, "ok");
    assert.equal(capturedAuth, `Basic ${activeKey}`);
    assert.notEqual(capturedAuth, `Basic ${Buffer.from(activeKey).toString("base64")}`);
    assert.notEqual(capturedAuth, `Basic ${Buffer.from(`:${activeKey}`).toString("base64")}`);

    // 2. Direct sanitizeErrorMessage redacts Basic, Bearer, windsurf_api_key, api_key (with : and =, case-insensitive)
    const directSanitized = sanitizeErrorMessage(
      `Authorization: Basic ${otherBasicSecret}, Authorization: Bearer ${otherBearerSecret}, authorization=Basic ${activeKey}, AUTHORIZATION=Bearer ${otherBearerSecret}, windsurf_api_key=${otherWsKey}, api_key:${otherApiKey}`,
      activeKey,
    );
    for (const secret of allSecrets) {
      assert.equal(directSanitized.includes(secret), false, `sanitized message must not contain ${secret}`);
    }
    assert.equal(/\bBasic\b/iu.test(directSanitized), false, "Basic scheme must be redacted");
    assert.equal(/\bBearer\b/iu.test(directSanitized), false, "Bearer scheme must be redacted");
    assert.equal(
      directSanitized,
      "Authorization=[redacted], Authorization=[redacted], authorization=[redacted], AUTHORIZATION=[redacted], windsurf_api_key=[redacted], api_key=[redacted]",
    );

    // 3. Redaction on Connect JSON error response
    const rConnectErr = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
        text: async () =>
          JSON.stringify({
            code: "invalid_argument",
            message: `rejected Authorization: Basic ${otherBasicSecret} and Authorization: Bearer ${otherBearerSecret} and authorization=Basic ${activeKey} windsurf_api_key=${otherWsKey} api_key=${otherApiKey}`,
          }),
      }),
    });
    assert.equal(rConnectErr.usage.status, "error");
    for (const secret of allSecrets) {
      assert.equal(rConnectErr.usage.message.includes(secret), false, `Connect error must not leak ${secret}`);
    }
    assert.equal(/\bBasic\b/iu.test(rConnectErr.usage.message), false);
    assert.equal(/\bBearer\b/iu.test(rConnectErr.usage.message), false);
    assert.equal(
      rConnectErr.usage.message,
      "Devin usage request failed (HTTP 400: invalid_argument rejected Authorization=[redacted] and Authorization=[redacted] and authorization=[redacted] windsurf_api_key=[redacted] api_key=[redacted]).",
    );
    assert.equal(providerUsageResultSchema.safeParse(rConnectErr).success, true);

    // 4. Redaction on network fetch exception
    const rNetworkErr = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => {
        throw new Error(
          `connect failed Authorization: Basic ${otherBasicSecret}; Authorization: Bearer ${otherBearerSecret}; authorization=Basic ${activeKey}; windsurf_api_key:${otherWsKey}; api_key=${otherApiKey}`,
        );
      },
    });
    assert.equal(rNetworkErr.usage.status, "error");
    for (const secret of allSecrets) {
      assert.equal(rNetworkErr.usage.message.includes(secret), false, `Network error must not leak ${secret}`);
    }
    assert.equal(/\bBasic\b/iu.test(rNetworkErr.usage.message), false);
    assert.equal(/\bBearer\b/iu.test(rNetworkErr.usage.message), false);
    assert.equal(
      rNetworkErr.usage.message,
      "connect failed Authorization=[redacted]; Authorization=[redacted]; authorization=[redacted]; windsurf_api_key=[redacted]; api_key=[redacted]",
    );
    assert.equal(providerUsageResultSchema.safeParse(rNetworkErr).success, true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// P3 (PLUG-499)
test("encodeGetUserStatusRequestProto produces exact wire bytes for all 7 Metadata fields and maps platform to os", async () => {
  const encoded = encodeGetUserStatusRequestProto({
    apiKey: "fake-key-01",
    extensionVersion: "3000.12.43",
  });

  // Hand-built byte-for-byte expected payload:
  // Outer field 1 (metadata): tag 0x0a, length 0x40 (64 bytes)
  // Inside Metadata (7 string fields):
  //   field 1  (0x0a) ide_name          = "chisel"      (6 bytes)
  //   field 2  (0x12) extension_version = "3000.12.43"  (10 bytes)
  //   field 3  (0x1a) api_key           = "fake-key-01" (11 bytes)
  //   field 4  (0x22) locale            = "en"          (2 bytes)
  //   field 5  (0x2a) os                = "linux"       (5 bytes)
  //   field 7  (0x3a) ide_version       = "3000.12.43"  (10 bytes)
  //   field 12 (0x62) extension_name    = "chisel"      (6 bytes)
  const expectedInner = Uint8Array.from([
    0x0a, 0x06, ...utf8Enc.encode("chisel"),
    0x12, 0x0a, ...utf8Enc.encode("3000.12.43"),
    0x1a, 0x0b, ...utf8Enc.encode("fake-key-01"),
    0x22, 0x02, ...utf8Enc.encode("en"),
    0x2a, 0x05, ...utf8Enc.encode("linux"),
    0x3a, 0x0a, ...utf8Enc.encode("3000.12.43"),
    0x62, 0x06, ...utf8Enc.encode("chisel"),
  ]);
  assert.equal(expectedInner.length, 64);
  const expectedOuter = Uint8Array.from([0x0a, 0x40, ...expectedInner]);

  assert.deepEqual(encoded, expectedOuter);

  // Snake-case wrapped metadata input produces identical wire bytes
  const encodedWrapped = encodeGetUserStatusRequestProto({
    metadata: {
      api_key: "fake-key-01",
      extension_version: "3000.12.43",
    },
  });
  assert.deepEqual(encodedWrapped, expectedOuter);

  // Verify fetchDevinUserStatus maps options.platform -> os and copies extensionVersion to ide_version
  const platformCases = [
    { platform: "linux", expectedOs: "linux" },
    { platform: "darwin", expectedOs: "macos" },
    { platform: "win32", expectedOs: "windows" },
    { platform: "freebsd", expectedOs: "linux" },
  ];

  for (const { platform, expectedOs } of platformCases) {
    let capturedBody = null;
    const res = await fetchDevinUserStatus(
      { api_key: "fake-key-01", api_server_url: "https://api.example.test" },
      {
        platform,
        extensionVersion: "3000.12.88",
        fetch: async (_url, init) => {
          capturedBody = init.body;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "application/json" }),
            json: async () => ({
              userStatus: { userId: "usr-p3-1", planStatus: { planInfo: { planName: "Pro" } } },
            }),
          };
        },
      },
    );
    assert.equal(res.kind, "ok");
    const meta = decodeProtoRequestMetadata(capturedBody);
    assert.deepEqual(meta.fieldNumbers, [1, 2, 3, 4, 5, 7, 12]);
    assert.equal(meta.ide_name, "chisel");
    assert.equal(meta.extension_version, "3000.12.88");
    assert.equal(meta.api_key, "fake-key-01");
    assert.equal(meta.locale, "en");
    assert.equal(meta.os, expectedOs);
    assert.equal(meta.ide_version, "3000.12.88");
    assert.equal(meta.extension_name, "chisel");
  }
});

// P4 (PLUG-499)
test("Connect JSON error responses map unauthenticated to expired and include sanitized code and message", async () => {
  const tmp = makeTempDir("devin-p4-");
  try {
    const activeKey = "fake-err-key-01";
    const otherSecret = "fake-err-other-02";
    const credPath = writeCredFile(
      tmp,
      ["credentials.toml"],
      `api_key = "${activeKey}"\napi_server_url = "https://api.example.test"\n`,
    );

    // 1. Connect unauthenticated variants (unauthenticated / UNAUTHENTICATED / 16) on HTTP 400 and 500 -> expired
    for (const [status, code] of [
      [400, "unauthenticated"],
      [500, "UNAUTHENTICATED"],
      [400, 16],
    ]) {
      const res = await readDevinUsage({
        env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
        fetch: async () => ({
          ok: false,
          status,
          headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
          text: async () => JSON.stringify({ code, message: "session expired" }),
        }),
      });
      assert.deepEqual(res, { supported: true, usage: { status: "expired" } });
      assert.equal(providerUsageResultSchema.safeParse(res).success, true);
    }

    // 2. JSON error with code and message (including charset parameter)
    const rInvalidArg = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
        text: async () => JSON.stringify({ code: "invalid_argument", message: "missing ide_name" }),
      }),
    });
    assert.equal(rInvalidArg.usage.status, "error");
    assert.equal(rInvalidArg.usage.planLabel, null);
    assert.equal(rInvalidArg.usage.accountEmail, null);
    assert.equal(
      rInvalidArg.usage.message,
      "Devin usage request failed (HTTP 400: invalid_argument missing ide_name).",
    );
    assert.equal(providerUsageResultSchema.safeParse(rInvalidArg).success, true);

    // 3. Code-only and message-only JSON errors (no trailing/leading extra spaces)
    const rCodeOnly = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ code: "failed_precondition", message: "   " }),
      }),
    });
    assert.equal(rCodeOnly.usage.message, "Devin usage request failed (HTTP 400: failed_precondition).");
    assert.equal(providerUsageResultSchema.safeParse(rCodeOnly).success, true);

    const rMsgOnly = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 503,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ code: "", message: "backend unavailable" }),
      }),
    });
    assert.equal(rMsgOnly.usage.message, "Devin usage request failed (HTTP 503: backend unavailable).");
    assert.equal(providerUsageResultSchema.safeParse(rMsgOnly).success, true);

    // 4. Secret inside JSON error message is masked via sanitizeErrorMessage
    const rLeakyJson = await readDevinUsage({
      env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
      fetch: async () => ({
        ok: false,
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () =>
          JSON.stringify({
            code: "invalid_argument",
            message: `bad key ${activeKey} and Authorization: Basic ${otherSecret}`,
          }),
      }),
    });
    assert.equal(rLeakyJson.usage.status, "error");
    assert.equal(rLeakyJson.usage.message.includes(activeKey), false);
    assert.equal(rLeakyJson.usage.message.includes(otherSecret), false);
    assert.equal(/\bBasic\b/iu.test(rLeakyJson.usage.message), false);
    assert.equal(
      rLeakyJson.usage.message,
      "Devin usage request failed (HTTP 400: invalid_argument bad key [redacted] and Authorization=[redacted]).",
    );
    assert.equal(providerUsageResultSchema.safeParse(rLeakyJson).success, true);

    // 5. Non-JSON (text/plain), empty body, malformed JSON, and empty code/message -> plain HTTP <status>
    const fallbackCases = [
      {
        status: 502,
        headers: new Headers({ "content-type": "text/plain" }),
        text: async () => `Bad gateway ${activeKey}`,
      },
      {
        status: 500,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => "",
      },
      {
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => "{not-json",
      },
      {
        status: 400,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ code: "  ", message: "" }),
      },
    ];
    for (const resp of fallbackCases) {
      const r = await readDevinUsage({
        env: { BB_DEVIN_CREDENTIALS_PATH: credPath },
        fetch: async () => ({ ok: false, ...resp }),
      });
      assert.equal(r.usage.status, "error");
      assert.equal(r.usage.message, `Devin usage request failed (HTTP ${resp.status}).`);
      assert.equal(r.usage.message.includes(activeKey), false);
      assert.equal(providerUsageResultSchema.safeParse(r).success, true);
    }

    // 6. Direct parseConnectErrorResponse check
    const parsedDirect = await parseConnectErrorResponse({
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ code: "invalid_argument", message: "bad field" }),
    });
    assert.deepEqual(parsedDirect, {
      isUnauthenticated: false,
      detail: "invalid_argument bad field",
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// L1 (PLUG-502)
test("listResources hides disconnected host without successful observation and getResource throws", async () => {
  let hosts = [
    { id: "host-online", name: "Online Node", status: "connected", type: "persistent" },
    { id: "host-offline", name: "Offline Node", status: "disconnected", type: "persistent" },
  ];
  const providersByHost = {
    "host-online": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
    "host-offline": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
  };

  let usageLimitsCalls = 0;
  let nextStatusPayload = { "acp-devin": { status: "unauthenticated" } };
  let registeredHandlers = null;

  const mockBb = {
    rpc: {
      register(_contract, handlers) {
        registeredHandlers = handlers;
      },
    },
    sdk: {
      hosts: { list: async () => hosts },
      providers: {
        list: async ({ hostId, capability }) => {
          assert.equal(capability, "usage");
          return providersByHost[hostId] ?? [];
        },
      },
      system: {
        usageLimits: async ({ providerId }) => {
          usageLimitsCalls += 1;
          assert.equal(providerId, "acp-devin");
          return nextStatusPayload;
        },
      },
    },
  };

  registerDevinUsageSource(mockBb, { now: () => 1_700_000_000_000 });
  const listHandler = registeredHandlers["provider-usage.v1.listResources"];
  const getHandler = registeredHandlers["provider-usage.v1.getResource"];

  // 1. Initial listResources returns only the connected host with 0 usageLimits calls
  const initialList = await listHandler({});
  assert.equal(usageLimitsCalls, 0);
  const parsedInitial = devinUsageSourceRpcContract["provider-usage.v1.listResources"].output.parse(initialList);
  assert.equal(parsedInitial.resources.length, 1);
  assert.equal(parsedInitial.resources[0].id, "host-online:acp-devin");

  // 2. getResource for disconnected unobserved host throws for both refresh=false and refresh=true without calling usageLimits
  for (const refresh of [false, true]) {
    await assert.rejects(
      () => getHandler({ resourceId: "host-offline:acp-devin", refresh }),
      /Usage resource no longer exists\./,
    );
  }
  assert.equal(usageLimitsCalls, 0);

  // 3. A connected host that only ever returned non-ok statuses disappears upon disconnecting
  const nonOkPayloads = [
    { status: "unauthenticated" },
    { status: "expired" },
    { status: "not_installed" },
    { status: "error", message: "temporary backend failure" },
  ];

  for (const payload of nonOkPayloads) {
    hosts = hosts.map((h) => (h.id === "host-online" ? { ...h, status: "connected" } : h));
    nextStatusPayload = { "acp-devin": payload };

    const callsBeforePoll = usageLimitsCalls;
    const measured = await getHandler({ resourceId: "host-online:acp-devin", refresh: true });
    assert.equal(usageLimitsCalls, callsBeforePoll + 1);
    const parsedMeasured = devinUsageSourceRpcContract["provider-usage.v1.getResource"].output.parse(measured);
    assert.equal(parsedMeasured.usage.status, payload.status);
    assert.equal(parsedMeasured.observedAt, null);

    // Transition host to disconnected -> disappears from listResources and getResource throws without polling
    hosts = hosts.map((h) => (h.id === "host-online" ? { ...h, status: "disconnected" } : h));
    const listAfterDisconnect = await listHandler({});
    const parsedAfterDisconnect =
      devinUsageSourceRpcContract["provider-usage.v1.listResources"].output.parse(listAfterDisconnect);
    assert.deepEqual(parsedAfterDisconnect.resources, []);
    assert.equal(usageLimitsCalls, callsBeforePoll + 1);

    for (const refresh of [false, true]) {
      await assert.rejects(
        () => getHandler({ resourceId: "host-online:acp-devin", refresh }),
        /Usage resource no longer exists\./,
      );
    }
    assert.equal(usageLimitsCalls, callsBeforePoll + 1);
  }
});

// L2 (PLUG-502)
test("disconnected host with prior successful observation stays listed and preserves accountKey and observedAt until plugin reload", async () => {
  const t1 = 1_700_000_100_000;
  const t2 = 1_700_000_200_000;
  let nowMs = t1;
  let hosts = [
    { id: "host-with-key", name: "Node A", status: "connected", type: "persistent" },
    { id: "host-null-key", name: "Node B", status: "connected", type: "persistent" },
  ];
  const providersByHost = {
    "host-with-key": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
    "host-null-key": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
  };

  let usageLimitsCalls = 0;
  const payloadsByHost = {
    "host-with-key": {
      "acp-devin": {
        status: "ok",
        accountKey: "cognition:devin:org-1:usr-1",
        accountEmail: "node-a@example.test",
        planLabel: "Pro",
        plan: { id: "pro", multiplier: null },
        windows: [],
      },
    },
    "host-null-key": {
      "acp-devin": {
        status: "ok",
        accountKey: null,
        accountEmail: null,
        planLabel: "Free",
        plan: { id: "free", multiplier: null },
        windows: [],
      },
    },
  };

  const makeMockBb = () => {
    let handlers = null;
    const bb = {
      rpc: {
        register(_contract, registered) {
          handlers = registered;
        },
      },
      sdk: {
        hosts: { list: async () => hosts },
        providers: {
          list: async ({ hostId, capability }) => {
            assert.equal(capability, "usage");
            return providersByHost[hostId] ?? [];
          },
        },
        system: {
          usageLimits: async ({ hostId, providerId }) => {
            usageLimitsCalls += 1;
            assert.equal(providerId, "acp-devin");
            return payloadsByHost[hostId];
          },
        },
      },
    };
    return { bb, getHandlers: () => handlers };
  };

  const firstInstance = makeMockBb();
  registerDevinUsageSource(firstInstance.bb, { now: () => nowMs });
  const listHandler = firstInstance.getHandlers()["provider-usage.v1.listResources"];
  const getHandler = firstInstance.getHandlers()["provider-usage.v1.getResource"];

  // 1. Observe status: "ok" on both hosts (one with accountKey, one with accountKey: null)
  const okWithKey = await getHandler({ resourceId: "host-with-key:acp-devin", refresh: false });
  assert.equal(okWithKey.usage.status, "ok");
  assert.equal(okWithKey.accountKey, "cognition:devin:org-1:usr-1");
  assert.equal(okWithKey.observedAt, t1);

  nowMs = t2;
  const okNullKey = await getHandler({ resourceId: "host-null-key:acp-devin", refresh: false });
  assert.equal(okNullKey.usage.status, "ok");
  assert.equal(okNullKey.accountKey, null);
  assert.equal(okNullKey.observedAt, t2);
  assert.equal(usageLimitsCalls, 2);

  // 2. Both hosts disconnect -> both remain listed and getResource returns local error with preserved accountKey/observedAt
  hosts = hosts.map((h) => ({ ...h, status: "disconnected" }));

  const listedOffline = await listHandler({});
  assert.equal(usageLimitsCalls, 2);
  const parsedOfflineList = devinUsageSourceRpcContract["provider-usage.v1.listResources"].output.parse(listedOffline);
  assert.equal(parsedOfflineList.resources.length, 2);
  assert.deepEqual(parsedOfflineList.resources[0], {
    id: "host-with-key:acp-devin",
    providerId: "acp-devin",
    label: "Devin",
    accountKey: "cognition:devin:org-1:usr-1",
    scope: { kind: "host", hostId: "host-with-key", hostName: "Node A" },
  });
  assert.deepEqual(parsedOfflineList.resources[1], {
    id: "host-null-key:acp-devin",
    providerId: "acp-devin",
    label: "Devin",
    accountKey: null,
    scope: { kind: "host", hostId: "host-null-key", hostName: "Node B" },
  });

  for (const refresh of [false, true]) {
    const offlineWithKey = await getHandler({ resourceId: "host-with-key:acp-devin", refresh });
    const parsedWithKey = devinUsageSourceRpcContract["provider-usage.v1.getResource"].output.parse(offlineWithKey);
    assert.deepEqual(parsedWithKey, {
      accountKey: "cognition:devin:org-1:usr-1",
      observedAt: t1,
      usage: {
        status: "error",
        message: 'Host "Node A" is disconnected.',
        plan: null,
        accountEmail: null,
        planLabel: null,
      },
    });

    const offlineNullKey = await getHandler({ resourceId: "host-null-key:acp-devin", refresh });
    const parsedNullKey = devinUsageSourceRpcContract["provider-usage.v1.getResource"].output.parse(offlineNullKey);
    assert.deepEqual(parsedNullKey, {
      accountKey: null,
      observedAt: t2,
      usage: {
        status: "error",
        message: 'Host "Node B" is disconnected.',
        plan: null,
        accountEmail: null,
        planLabel: null,
      },
    });
  }
  assert.equal(usageLimitsCalls, 2);

  // 3. Re-registering registerDevinUsageSource (plugin reload) drops in-memory observation maps -> both hidden and throw
  const reloadedInstance = makeMockBb();
  registerDevinUsageSource(reloadedInstance.bb, { now: () => nowMs });
  const reloadedList = reloadedInstance.getHandlers()["provider-usage.v1.listResources"];
  const reloadedGet = reloadedInstance.getHandlers()["provider-usage.v1.getResource"];

  const listedAfterReload = await reloadedList({});
  const parsedAfterReload =
    devinUsageSourceRpcContract["provider-usage.v1.listResources"].output.parse(listedAfterReload);
  assert.deepEqual(parsedAfterReload.resources, []);

  for (const resourceId of ["host-with-key:acp-devin", "host-null-key:acp-devin"]) {
    for (const refresh of [false, true]) {
      await assert.rejects(
        () => reloadedGet({ resourceId, refresh }),
        /Usage resource no longer exists\./,
      );
    }
  }
  assert.equal(usageLimitsCalls, 2);
});

// L3 (PLUG-502)
test("connected hosts remain listed including unauthenticated and listResources stays deterministic without network", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("listResources must never call fetch");
  };

  try {
    const hosts = [
      { id: "host-unauth", name: "Auth Node", status: "connected", type: "persistent" },
      { id: "host-empty-label", name: "Fallback Node", status: "connected", type: "persistent" },
      { id: "host-ephemeral", name: "Ephemeral Node", status: "connected", type: "ephemeral" },
    ];
    const providersByHost = {
      "host-unauth": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
      "host-empty-label": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "   " }],
      "host-ephemeral": [{ id: "acp-devin", pluginId: "provider-devin", displayName: "Devin" }],
    };

    let usageLimitsCalls = 0;
    let registeredHandlers = null;

    const mockBb = {
      rpc: {
        register(_contract, handlers) {
          registeredHandlers = handlers;
        },
      },
      sdk: {
        hosts: { list: async () => hosts },
        providers: {
          list: async ({ hostId, capability }) => {
            assert.equal(capability, "usage");
            return providersByHost[hostId] ?? [];
          },
        },
        system: {
          usageLimits: async ({ hostId, providerId }) => {
            usageLimitsCalls += 1;
            assert.equal(providerId, "acp-devin");
            assert.equal(hostId, "host-unauth");
            return { "acp-devin": { status: "unauthenticated" } };
          },
        },
      },
    };

    registerDevinUsageSource(mockBb, { now: () => 1_700_000_300_000 });
    const listHandler = registeredHandlers["provider-usage.v1.listResources"];
    const getHandler = registeredHandlers["provider-usage.v1.getResource"];

    // 1. Before first poll: connected hosts listed (including empty displayName -> "Devin"), ephemeral skipped, 0 network/usageLimits calls
    const listFirst = await listHandler({});
    const listSecond = await listHandler({});
    assert.equal(usageLimitsCalls, 0);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(listFirst, listSecond);

    const parsedList = devinUsageSourceRpcContract["provider-usage.v1.listResources"].output.parse(listFirst);
    assert.equal(parsedList.label, undefined);
    assert.deepEqual(parsedList.resources, [
      {
        id: "host-unauth:acp-devin",
        providerId: "acp-devin",
        label: "Devin",
        accountKey: null,
        scope: { kind: "host", hostId: "host-unauth", hostName: "Auth Node" },
      },
      {
        id: "host-empty-label:acp-devin",
        providerId: "acp-devin",
        label: "Devin",
        accountKey: null,
        scope: { kind: "host", hostId: "host-empty-label", hostName: "Fallback Node" },
      },
    ]);

    // 2. Poll connected unauthenticated host -> returns unauthenticated with accountKey: null and observedAt: null
    const unauthMeasurement = await getHandler({ resourceId: "host-unauth:acp-devin", refresh: false });
    assert.equal(usageLimitsCalls, 1);
    assert.equal(fetchCalls, 0);
    const parsedUnauth =
      devinUsageSourceRpcContract["provider-usage.v1.getResource"].output.parse(unauthMeasurement);
    assert.equal(parsedUnauth.usage.status, "unauthenticated");
    assert.equal(parsedUnauth.accountKey, null);
    assert.equal(parsedUnauth.observedAt, null);

    // 3. Connected unauthenticated host remains listed and repeated listResources calls remain deterministic without usageLimits/fetch
    const listAfterPoll1 = await listHandler({});
    const listAfterPoll2 = await listHandler({});
    assert.equal(usageLimitsCalls, 1);
    assert.equal(fetchCalls, 0);
    assert.deepEqual(listAfterPoll1, listFirst);
    assert.deepEqual(listAfterPoll2, listFirst);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
