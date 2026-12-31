/**
 * Acceptance tests T1–T20 for PLUG-648 (orchestrator §64.2–§64.4, ADR-0109).
 * All leak-shaped values are imported exclusively from `./fixtures/leak-samples.ts`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parsePolicy as loadPolicy, pickRoute, pickVerifiedRoute, type Policy } from "../src/policy.js";
import { parseProjectConfigs } from "../src/project-config.js";
import {
  ALWAYS_GUARDED_GATEWAYS,
  assessPublicPacket,
  buildPublicPacket,
  classifyGuardedRoute,
  formatPublicEgressLog,
  withPublicEgress,
  withPublicEgressDenied,
} from "../src/public-egress.js";
import {
  createEgressGuard,
  ensurePiEgressExtension,
} from "../src/egress-guard.js";
import {
  isZeroLeakRefusal,
  zeroLeakGate,
  type ZeroLeakGateInput,
} from "../src/zero-leak-gate.js";
import { PUBLIC_EGRESS_SAMPLES } from "./fixtures/leak-samples.js";

function basePolicy(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    routes: {
      "a6api-guarded": { preset: "p-a6api-guard", provider: "pi", model: "a6api-guard/claude-opus-5-6" },
      "other-public": { preset: "p-other-pub", provider: "acp-opencode" },
      trusted: { preset: "p-trusted", provider: "claude-code", trust: "trusted-cloud" },
    },
    levels: {
      simple: { chain: ["a6api-guarded", "other-public", "trusted"], role: "executor" },
      review: { chain: ["a6api-guarded", "trusted"], role: "auditor" },
      spec: { chain: ["a6api-guarded", "trusted"], role: "executor" },
      research: { chain: ["a6api-guarded", "trusted"], role: "researcher" },
      architect: { chain: ["a6api-guarded", "trusted"], role: "architect" },
      "release-audit": { chain: ["a6api-guarded", "trusted"], role: "auditor", autoFallback: true },
    },
    publicProjects: ["p-pub"],
    confidentialPaths: ["src/secret/**", "private/**"],
    publicEgress: {
      gateways: ["a6api"],
      projects: ["p-priv"],
      port: 18791,
    },
    ...extra,
  };
}

// ── T1–T5: Policy and Route ─────────────────────────────────────────

test("T1: without publicEgress, gate behavior is unchanged and guard does not listen", () => {
  const raw = basePolicy();
  delete raw.publicEgress;
  const loaded = loadPolicy(JSON.stringify(raw));
  assert.equal(loaded.errors.length, 0);
  assert.equal(loaded.policy?.publicEgress, undefined);

  const gate = zeroLeakGate({
    route: { provider: "acp-opencode" },
    routeName: "other-public",
    projectId: "p-priv",
    policy: loaded.policy,
  });
  assert.equal(gate.allowed, false);
  if (!gate.allowed) assert.equal(gate.error.code, "sandbox-not-implemented");

  const guard = createEgressGuard();
  assert.equal(guard.getStatus().status, "stopped");
  assert.equal(guard.getStatus().port, null);
});

test("T2: direct a6api/... preset returns needs-configuration everywhere", async () => {
  assert.ok((ALWAYS_GUARDED_GATEWAYS as readonly string[]).includes("a6api"));
  const raw = basePolicy({
    routes: {
      "a6api-direct": { preset: "p-a6-direct", provider: "pi", model: "a6api/claude-opus-5-6" },
      trusted: { preset: "p-trusted", provider: "claude-code", trust: "trusted-cloud" },
    },
    levels: {
      simple: { chain: ["a6api-direct", "trusted"], role: "executor" },
    },
  });
  const policy = loadPolicy(JSON.stringify(raw)).policy!;
  const presets = new Map([
    ["p-a6-direct", { name: "p-a6-direct", providerId: "pi", model: "a6api/claude-opus-5-6" }],
    ["p-trusted", { name: "p-trusted", providerId: "claude-code", model: "claude-opus-5-6" }],
  ]);

  // Public project
  await assert.rejects(
    () =>
      pickVerifiedRoute(
        policy,
        "simple",
        { zeroLeak: { projectId: "p-pub" } },
        async (n) => presets.get(n) ?? null,
      ),
    (e: { code?: string }) => e.code === "needs-configuration",
  );

  // Private project
  await assert.rejects(
    () =>
      pickVerifiedRoute(
        policy,
        "simple",
        { zeroLeak: { projectId: "p-priv" } },
        async (n) => presets.get(n) ?? null,
      ),
    (e: { code?: string }) => e.code === "needs-configuration",
  );

  // Explicit --route
  await assert.rejects(
    () =>
      pickVerifiedRoute(
        policy,
        "simple",
        { requested: "a6api-direct", zeroLeak: { projectId: "p-pub" } },
        async (n) => presets.get(n) ?? null,
      ),
    (e: { code?: string }) => e.code === "needs-configuration",
  );

  // One-off --preset
  const oneOffCls = classifyGuardedRoute({
    route: { provider: "pi" },
    preset: { providerId: "pi", model: "a6api/claude-opus-5-6" },
    policy,
    projectId: "p-pub",
  });
  assert.equal(oneOffCls.configViolation, "direct-untrusted-gateway");
  const oneOffGate = zeroLeakGate({
    route: { provider: "pi" },
    routeName: "preset:p-a6-direct",
    projectId: "p-pub",
    policy,
    guarded: oneOffCls.guarded,
    guardedConfigViolation: oneOffCls.configViolation,
  });
  assert.equal(oneOffGate.allowed, false);
  if (!oneOffGate.allowed) assert.equal(oneOffGate.error.code, "needs-configuration");
});

test("T3: a6api route with explicit trust: trusted-cloud returns needs-configuration", async () => {
  const raw = basePolicy({
    routes: {
      "a6api-elevated": {
        preset: "p-a6api-guard",
        provider: "pi",
        model: "a6api-guard/claude-opus-5-6",
        trust: "trusted-cloud",
      },
    },
    levels: {
      simple: { chain: ["a6api-elevated"], role: "executor" },
    },
  });
  const policy = loadPolicy(JSON.stringify(raw)).policy!;
  const cls = classifyGuardedRoute({
    route: policy.routes["a6api-elevated"]!,
    preset: { providerId: "pi", model: "a6api-guard/claude-opus-5-6" },
    policy,
    projectId: "p-pub",
  });
  assert.equal(cls.configViolation, "elevated-untrusted-gateway");
  const gate = zeroLeakGate({
    route: policy.routes["a6api-elevated"]!,
    routeName: "a6api-elevated",
    projectId: "p-pub",
    policy,
    guarded: cls.guarded,
    guardedConfigViolation: cls.configViolation,
  });
  assert.equal(gate.allowed, false);
  if (!gate.allowed) assert.equal(gate.error.code, "needs-configuration");
});

test("T4: publicEgress in project layer, port 80, and 33 gateways are all policy errors", () => {
  // 1) Port 80 -> error
  const badPort = loadPolicy(JSON.stringify(basePolicy({
    publicEgress: { gateways: ["a6api"], projects: [], port: 80 },
  })));
  assert.ok(badPort.errors.some((e) => e.path === "publicEgress.port"));

  // 2) 33 gateways -> error (32 is max)
  const gateways32 = Array.from({ length: 32 }, (_, i) => `gw-${i + 1}`);
  const ok32 = loadPolicy(JSON.stringify(basePolicy({
    publicEgress: { gateways: gateways32, projects: [], port: 18791 },
  })));
  assert.equal(ok32.errors.length, 0);

  const gateways33 = [...gateways32, "gw-33"];
  const bad33 = loadPolicy(JSON.stringify(basePolicy({
    publicEgress: { gateways: gateways33, projects: [], port: 18791 },
  })));
  assert.ok(bad33.errors.some((e) => e.path === "publicEgress.gateways"));

  // 3) Project layer setting publicEgress -> policy error pol.projectPublicEgress
  const globalPolicyRaw = JSON.stringify(basePolicy());
  const projectConfigsRaw = JSON.stringify({
    "p-priv": {
      policy: {
        publicEgress: { gateways: ["a6api"], projects: ["p-priv"] },
      },
    },
  });
  const parsed = parseProjectConfigs(projectConfigsRaw, loadPolicy(globalPolicyRaw));
  const layer = parsed.projects.get("p-priv");
  assert.ok(layer, "project layer parsed");
  assert.ok(
    layer!.load.errors.some((e) => e.path.includes("publicEgress")),
    "project layer publicEgress must be rejected",
  );
});

test("T5: helper, release-audit, review, spec, research, architect, and no-code skip guarded route and refuse --route", () => {
  const policy = loadPolicy(JSON.stringify(basePolicy())).policy!;
  const cleanVerdict = { verdict: "clean" as const, reasons: [] };

  const cases: Array<{ label: string; level: string; noCode?: boolean; isHelper?: boolean }> = [
    { label: "helper", level: "simple", isHelper: true },
    { label: "release-audit", level: "release-audit" },
    { label: "review", level: "review" },
    { label: "spec", level: "spec" },
    { label: "research", level: "research" },
    { label: "architect", level: "architect" },
    { label: "no-code", level: "simple", noCode: true },
  ];

  for (const c of cases) {
    // Chain pick skips guarded route and selects trusted
    const picked = pickRoute(policy, c.level, {
      zeroLeak: {
        projectId: "p-priv",
        sandboxAvailable: true,
        egressVerdict: cleanVerdict,
        egressGuardReady: true,
        noCode: c.noCode,
        isHelper: c.isHelper,
      },
    });
    assert.equal(picked.name, "trusted", `${c.label}: chain should skip guarded route`);

    // Explicit --route refuses with needs-configuration
    assert.throws(
      () =>
        pickRoute(policy, c.level, {
          requested: "a6api-guarded",
          zeroLeak: {
            projectId: "p-priv",
            sandboxAvailable: true,
            egressVerdict: cleanVerdict,
            egressGuardReady: true,
            noCode: c.noCode,
            isHelper: c.isHelper,
          },
        }),
      (e: { code?: string }) => e.code === "needs-configuration",
      `${c.label}: explicit --route must fail with needs-configuration`,
    );
  }
});

// ── T6–T14: Packet Assessment ───────────────────────────────────────

test("T6 & T7: clean task builds by whitelist and excludes comments, project name, and preset instructions", async () => {
  const res = await assessPublicPacket({
    title: "Add helper formatter",
    description: "Format numbers with two decimals in src/format.ts.",
    instructions: "Keep output deterministic.",
    designCheckPacket: "Design: pure function.",
    specSections: [{ path: "docs/spec.md", heading: "§1", content: "Return fixed-point string." }],
    attachments: [{ name: "notes.txt", content: "Edge case: zero." }],
    hostname: "testbox",
  });
  assert.equal(res.verdict, "clean");
  assert.equal(res.reasons.length, 0);
  assert.ok(res.packet);
  assert.ok(res.packet!.includes("Add helper formatter"));
  assert.ok(res.packet!.includes("Keep output deterministic."));
  assert.ok(res.packet!.includes("Return fixed-point string."));
  assert.ok(res.packet!.includes("Edge case: zero."));
  assert.ok(res.packet!.includes("/workspace"));

  // T7: buildPublicPacket ignores extra non-whitelisted fields completely
  const marker = "SENTINEL_FORBIDDEN_MARKER_991";
  const built = buildPublicPacket({
    title: "Clean title",
    description: "Clean description",
    // Passing extra keys via cast simulates accidental comment/project/preset inclusion
    ...({ comments: [marker], projectName: marker, presetInstructions: marker } as Record<string, unknown>),
  });
  assert.equal(built.includes(marker), false);
});

test("T8: API key, email, server URL, host path, thread id, and project id become redacted with zero originals", async () => {
  const S = PUBLIC_EGRESS_SAMPLES;
  const description = [
    `Key: ${S.apiKey}`,
    `Email: ${S.personalEmail}`,
    `Server: ${S.serverUrl}`,
    `Path: ${S.hostPath}`,
    `Thread: ${S.threadId}`,
    `Project: ${S.projectId}`,
  ].join("\n");

  const res = await assessPublicPacket({
    title: "Fix endpoint",
    description,
    dlpOptions: {
      serverUrl: S.serverUrl,
      hostPaths: [S.hostPath],
      knownThreadIds: [S.threadId],
    },
    hostname: "testbox",
  });

  assert.equal(res.verdict, "redacted");
  assert.equal(res.reasons.length, 0);
  assert.ok(res.packet);
  for (const raw of [S.apiKey, S.personalEmail, S.getbbHost, S.hostPath, S.threadId, S.projectId]) {
    assert.equal(res.packet!.includes(raw), false, `original value must not appear in packet`);
  }
  assert.ok(res.packet!.includes("__BB_REDACTED_SECRET_"));
});

test("T9: residual scan finding not covered by DLP masks produces blocked residual-finding", async () => {
  const res = await assessPublicPacket({
    title: "Check token",
    description: `Token value: ${PUBLIC_EGRESS_SAMPLES.unmaskedToken}`,
    hostname: "testbox",
  });
  assert.equal(res.verdict, "blocked");
  assert.ok(res.reasons.includes("residual-finding"));
  assert.equal(res.packet, undefined);
});

test("T10: image, invalid UTF-8, >256 KiB text, and unreadable attachment each block with specific reason", async () => {
  const img = await assessPublicPacket({
    title: "T",
    description: "D",
    attachments: [{ name: "shot.png", mimeType: "image/png", content: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
    hostname: "testbox",
  });
  assert.equal(img.verdict, "blocked");
  assert.ok(img.reasons.includes("attachment-not-text"));

  const badUtf8 = await assessPublicPacket({
    title: "T",
    description: "D",
    attachments: [{ name: "raw.txt", content: Buffer.from([0xff, 0xfe, 0x80, 0x81]) }],
    hostname: "testbox",
  });
  assert.equal(badUtf8.verdict, "blocked");
  assert.ok(badUtf8.reasons.includes("attachment-not-text"));

  const big = await assessPublicPacket({
    title: "T",
    description: "D",
    attachments: [{ name: "big.txt", content: "a".repeat(300 * 1024) }],
    hostname: "testbox",
  });
  assert.equal(big.verdict, "blocked");
  assert.ok(big.reasons.includes("packet-too-large"));

  const readErr = await assessPublicPacket({
    title: "T",
    description: "D",
    attachments: [{
      name: "missing.txt",
      read: async () => { throw new Error("ENOENT"); },
    }],
    hostname: "testbox",
  });
  assert.equal(readErr.verdict, "blocked");
  assert.ok(readErr.reasons.includes("scan-failed"));
});

test("T11 & T12: closed paths block on attachment, branch diff, confidential text mention, unreadable diff; builtin .env mention allowed", async () => {
  const confidentialPaths = ["src/auth/**", "vault/**"];

  // T11a: closed path in attachment
  const attRes = await assessPublicPacket({
    title: "T",
    description: "D",
    attachments: [{ name: "src/auth/token.ts", content: "export const x = 1;" }],
    confidentialPaths,
    hostname: "testbox",
  });
  assert.equal(attRes.verdict, "blocked");
  assert.ok(attRes.reasons.includes("closed-path"));

  // T11b: closed path in branch diff
  const diffRes = await assessPublicPacket({
    title: "T",
    description: "D",
    changedFiles: ["src/auth/login.ts"],
    confidentialPaths,
    hostname: "testbox",
  });
  assert.equal(diffRes.verdict, "blocked");
  assert.ok(diffRes.reasons.includes("closed-path"));

  // T11c: confidential path mentioned in text
  const textRes = await assessPublicPacket({
    title: "T",
    description: "Please inspect src/auth/session.ts for timing bugs.",
    confidentialPaths,
    hostname: "testbox",
  });
  assert.equal(textRes.verdict, "blocked");
  assert.ok(textRes.reasons.includes("closed-path"));

  // T11d: unreadable diff -> fail-closed closed-path
  const unreadableDiff = await assessPublicPacket({
    title: "T",
    description: "D",
    diffFailed: true,
    confidentialPaths,
    hostname: "testbox",
  });
  assert.equal(unreadableDiff.verdict, "blocked");
  assert.ok(unreadableDiff.reasons.includes("closed-path"));

  // T12a: mentioning `.env` in text is allowed
  const envMention = await assessPublicPacket({
    title: "Ignore env",
    description: "Добавь `.env` в игнор (.gitignore).",
    confidentialPaths,
    hostname: "testbox",
  });
  assert.equal(envMention.verdict, "clean");

  // T12b: branch actually modifying `.env` -> closed-path
  const envChanged = await assessPublicPacket({
    title: "Ignore env",
    description: "Добавь `.env` в игнор.",
    changedFiles: [".env"],
    confidentialPaths,
    hostname: "testbox",
  });
  assert.equal(envChanged.verdict, "blocked");
  assert.ok(envChanged.reasons.includes("closed-path"));
});

test("T13: editing description between assessment and spawn changes SHA-256 and recomputes verdict", async () => {
  const first = await assessPublicPacket({
    title: "Task",
    description: "Initial clean text.",
    hostname: "testbox",
  });
  assert.equal(first.verdict, "clean");

  const benignEdit = await assessPublicPacket({
    title: "Task",
    description: "Updated clean text with extra detail.",
    hostname: "testbox",
  });
  assert.equal(benignEdit.verdict, "clean");
  assert.notEqual(benignEdit.sha256, first.sha256);

  const secretEdit = await assessPublicPacket({
    title: "Task",
    description: `Updated with unmasked token ${PUBLIC_EGRESS_SAMPLES.unmaskedToken}`,
    hostname: "testbox",
  });
  assert.equal(secretEdit.verdict, "blocked");
  assert.ok(secretEdit.reasons.includes("residual-finding"));
  assert.notEqual(secretEdit.sha256, first.sha256);
});

test("T14: attach, log line, and gate refusal contain only categories and counts, never raw values or fragments", async () => {
  const S = PUBLIC_EGRESS_SAMPLES;
  const res = await assessPublicPacket({
    title: "T",
    description: `Key ${S.apiKey} and ${S.personalEmail} and ${S.unmaskedToken}`,
    hostname: "testbox",
  });
  assert.equal(res.verdict, "blocked");
  const attachStr = withPublicEgress(null, res.attachRecord) ?? "";
  const logLine = formatPublicEgressLog({
    action: "assessed",
    taskKey: "DEMO-1",
    verdict: res.verdict,
    reasons: res.reasons,
    counts: res.counts,
  });
  const policy = loadPolicy(JSON.stringify(basePolicy())).policy!;
  const gate = zeroLeakGate({
    route: policy.routes["a6api-guarded"]!,
    routeName: "a6api-guarded",
    projectId: "p-priv",
    policy,
    guarded: true,
    egressVerdict: res,
    sandboxAvailable: true,
    egressGuardReady: true,
  });
  assert.equal(gate.allowed, false);
  const refusalStr = !gate.allowed ? JSON.stringify({ message: gate.error.message, details: gate.details }) : "";

  for (const surface of [attachStr, logLine, refusalStr]) {
    for (const secret of [S.apiKey, S.personalEmail, S.unmaskedToken]) {
      assert.equal(surface.includes(secret), false, "no raw value in attach/log/refusal");
    }
  }
  assert.ok(logLine.includes("public-egress: assessed task=DEMO-1 verdict=blocked"));
  assert.ok(logLine.includes("residual-finding"));
});

// ── T15–T20: Gate Decision Table ────────────────────────────────────

test("T15: every row of §64.4 table and adjacent row precedence", () => {
  const policy = loadPolicy(JSON.stringify(basePolicy())).policy!;
  const base: ZeroLeakGateInput = {
    route: policy.routes["a6api-guarded"]!,
    routeName: "a6api-guarded",
    projectId: "p-priv",
    policy,
    guarded: true,
    privacy: "normal",
    touchesConfidentialPaths: false,
    hasUntrustedOperatorMetadata: false,
    unconfirmedRepository: false,
    publicEgressDenied: false,
    egressVerdict: { verdict: "clean", reasons: [] },
    sandboxAvailable: true,
    egressGuardReady: true,
  };

  // Row 8: all clear -> snapshot-sandbox
  const r8 = zeroLeakGate(base);
  assert.equal(r8.allowed, true);
  if (r8.allowed) assert.equal(r8.executionMode, "snapshot-sandbox");

  // Row 7: sandbox unavailable / guard not ready -> sandbox-unavailable
  const r7a = zeroLeakGate({ ...base, sandboxAvailable: false });
  assert.equal(r7a.allowed, false);
  if (!r7a.allowed) assert.equal(r7a.error.code, "sandbox-unavailable");

  const r7b = zeroLeakGate({ ...base, egressGuardReady: false });
  assert.equal(r7b.allowed, false);
  if (!r7b.allowed) assert.equal(r7b.error.code, "sandbox-unavailable");

  // Row 6 vs Row 7: blocked verdict wins over sandboxUnavailable
  const r6over7 = zeroLeakGate({
    ...base,
    egressVerdict: { verdict: "blocked", reasons: ["residual-finding"] },
    sandboxAvailable: false,
  });
  assert.equal(r6over7.allowed, false);
  if (!r6over7.allowed) {
    assert.equal(r6over7.error.code, "public-egress-blocked");
    assert.equal(isZeroLeakRefusal(r6over7.error), true);
  }

  // Row 5 vs Row 6: denied wins over absent verdict
  const r5over6 = zeroLeakGate({
    ...base,
    publicEgressDenied: true,
    egressVerdict: null,
  });
  assert.equal(r5over6.allowed, false);
  if (!r5over6.allowed) {
    assert.equal(r5over6.error.code, "public-egress-blocked");
    assert.deepEqual(r5over6.details.reasons, ["denied"]);
  }

  // Row 4 vs Row 5: private project not in publicEgress.projects wins over denied
  const r4over5 = zeroLeakGate({
    ...base,
    projectId: "p-unknown-priv",
    publicEgressDenied: true,
  });
  assert.equal(r4over5.allowed, false);
  if (!r4over5.allowed) {
    assert.equal(r4over5.error.code, "route-unavailable");
    assert.deepEqual(r4over5.details.reasons, ["private-project"]);
  }

  // Row 3 vs Row 4: unconfirmedRepository wins over private project
  const r3over4 = zeroLeakGate({
    ...base,
    projectId: "p-unknown-priv",
    unconfirmedRepository: true,
  });
  assert.equal(r3over4.allowed, false);
  if (!r3over4.allowed) assert.equal(r3over4.error.code, "sandbox-not-implemented");

  // Row 2 vs Row 3: strict privacy wins over unconfirmedRepository
  const r2over3 = zeroLeakGate({
    ...base,
    privacy: "strict",
    unconfirmedRepository: true,
  });
  assert.equal(r2over3.allowed, false);
  if (!r2over3.allowed) assert.equal(r2over3.error.code, "route-unavailable");

  // Row 1 vs Row 2: config violation wins over strict privacy
  const r1over2 = zeroLeakGate({
    ...base,
    guardedConfigViolation: "missing-confidential-paths",
    privacy: "strict",
  });
  assert.equal(r1over2.allowed, false);
  if (!r1over2.allowed) assert.equal(r1over2.error.code, "needs-configuration");
});

test("T16 & T17: blocked verdict closes all public routes even on publicProjects; without trusted -> public-egress-blocked", () => {
  const policyWithTrusted = loadPolicy(JSON.stringify(basePolicy({ confidentialPaths: [] }))).policy!;

  // T16: chain [a6api-guarded, other-public, trusted] on publicProjects -> skips BOTH public routes, picks trusted!
  const picked = pickRoute(policyWithTrusted, "simple", {
    zeroLeak: {
      projectId: "p-pub",
      egressVerdict: { verdict: "blocked", reasons: ["residual-finding"] },
      sandboxAvailable: true,
      egressGuardReady: true,
    },
  });
  assert.equal(picked.name, "trusted");

  // T17: same without trusted -> throws public-egress-blocked (which isZeroLeakRefusal recognizes for run-queue blocked)
  const policyNoTrusted = loadPolicy(JSON.stringify(basePolicy({
    confidentialPaths: [],
    levels: {
      simple: { chain: ["a6api-guarded", "other-public"], role: "executor" },
    },
  }))).policy!;
  assert.throws(
    () =>
      pickRoute(policyNoTrusted, "simple", {
        zeroLeak: {
          projectId: "p-pub",
          egressVerdict: { verdict: "blocked", reasons: ["closed-path"] },
          sandboxAvailable: true,
          egressGuardReady: true,
        },
      }),
    (e: unknown) => {
      const err = e as { code?: string };
      return err.code === "public-egress-blocked" && isZeroLeakRefusal(e);
    },
  );
});

test("T18: private project not listed -> refusal; listed without confidentialPaths -> needs-configuration; with confidentialPaths -> allowed", () => {
  const polWithoutConf = loadPolicy(JSON.stringify(basePolicy({ confidentialPaths: [] }))).policy!;
  const polWithConf = loadPolicy(JSON.stringify(basePolicy())).policy!;
  const route = polWithConf.routes["a6api-guarded"]!;

  // Not in publicEgress.projects -> route-unavailable (private-project)
  const g1 = zeroLeakGate({
    route,
    routeName: "a6api-guarded",
    projectId: "p-other-priv",
    policy: polWithConf,
    guarded: true,
    egressVerdict: { verdict: "clean" },
    sandboxAvailable: true,
    egressGuardReady: true,
  });
  assert.equal(g1.allowed, false);
  if (!g1.allowed) assert.equal(g1.error.code, "route-unavailable");

  // In publicEgress.projects WITHOUT confidentialPaths -> needs-configuration
  const clsNoConf = classifyGuardedRoute({
    route,
    policy: polWithoutConf,
    projectId: "p-priv",
    levelRole: "executor",
  });
  assert.equal(clsNoConf.configViolation, "missing-confidential-paths");
  const g2 = zeroLeakGate({
    route,
    routeName: "a6api-guarded",
    projectId: "p-priv",
    policy: polWithoutConf,
    guarded: clsNoConf.guarded,
    guardedConfigViolation: clsNoConf.configViolation,
    egressVerdict: { verdict: "clean" },
    sandboxAvailable: true,
    egressGuardReady: true,
  });
  assert.equal(g2.allowed, false);
  if (!g2.allowed) assert.equal(g2.error.code, "needs-configuration");

  // In publicEgress.projects WITH confidentialPaths -> allowed in snapshot-sandbox
  const clsWithConf = classifyGuardedRoute({
    route,
    policy: polWithConf,
    projectId: "p-priv",
    levelRole: "executor",
  });
  assert.equal(clsWithConf.configViolation, undefined);
  const g3 = zeroLeakGate({
    route,
    routeName: "a6api-guarded",
    projectId: "p-priv",
    policy: polWithConf,
    guarded: clsWithConf.guarded,
    egressVerdict: { verdict: "clean" },
    sandboxAvailable: true,
    egressGuardReady: true,
  });
  assert.equal(g3.allowed, true);
  if (g3.allowed) assert.equal(g3.executionMode, "snapshot-sandbox");
});

test("T19: tampered unwritable extension fails ensurePiEgressExtension and triggers sandbox-unavailable", async () => {
  const tmpDir = await mkdtemp(path.join("/tmp", "bb-ext-test-"));
  const extDir = path.join(tmpDir, "extensions");
  await mkdir(extDir, { recursive: true });
  const target = path.join(extDir, "bb-egress.ts");
  try {
    // 1) Normal install succeeds
    const first = await ensurePiEgressExtension({ extensionsDir: extDir });
    assert.equal(first.ok, true);
    assert.equal(first.overwritten, true);

    // 2) Tamper file -> verify overwrites it back to valid SHA-256
    await writeFile(target, "// tampered\n");
    const repaired = await ensurePiEgressExtension({ extensionsDir: extDir });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.overwritten, true);
    assert.equal(repaired.sha256, first.sha256);

    // 3) Tamper and make extensionsDir read-only so overwrite fails -> ok: false -> row 7 sandbox-unavailable
    await writeFile(target, "// tampered again\n");
    await chmod(extDir, 0o555);
    const failed = await ensurePiEgressExtension({ extensionsDir: extDir });
    assert.equal(failed.ok, false);

    const policy = loadPolicy(JSON.stringify(basePolicy())).policy!;
    const gate = zeroLeakGate({
      route: policy.routes["a6api-guarded"]!,
      routeName: "a6api-guarded",
      projectId: "p-priv",
      policy,
      guarded: true,
      egressVerdict: { verdict: "clean" },
      sandboxAvailable: true,
      egressGuardReady: failed.ok,
    });
    assert.equal(gate.allowed, false);
    if (!gate.allowed) assert.equal(gate.error.code, "sandbox-unavailable");
  } finally {
    await chmod(extDir, 0o755).catch(() => undefined);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("T20: denied flag persists in attach and enforces identical refusal across initial, reissue, and deferred paths", () => {
  const policy = loadPolicy(JSON.stringify(basePolicy())).policy!;
  const attach = withPublicEgressDenied(null);
  assert.ok(attach);
  const denied = JSON.parse(attach!).public_egress?.denied === true;
  assert.equal(denied, true);

  for (const routeName of ["a6api-guarded", "other-public"] as const) {
    const route = policy.routes[routeName]!;
    const res = zeroLeakGate({
      route,
      routeName,
      projectId: "p-pub",
      policy,
      guarded: routeName === "a6api-guarded",
      publicEgressDenied: denied,
      egressVerdict: { verdict: "clean" },
      sandboxAvailable: true,
      egressGuardReady: true,
    });
    assert.equal(res.allowed, false);
    if (!res.allowed) assert.equal(res.error.code, "public-egress-blocked");
  }
});
