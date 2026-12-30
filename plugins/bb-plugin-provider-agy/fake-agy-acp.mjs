#!/usr/bin/env node
/**
 * A stand-in for `agy acp`: a newline-JSON-RPC ACP server on stdin/stdout,
 * driven entirely by env + prompt markers so the wrapper's whole automaton
 * is testable with no network and no Google account.
 *
 * Env:
 *   AGY_FAKE_TRANSCRIPT     append every inbound JSON-RPC line here (NDJSON)
 *   AGY_FAKE_RECORD_ENV     comma-separated env names recorded into transcript
 *   AGY_FAKE_MODE_BY_LABEL  JSON {"<homeLabel>": "<mode>"} — the label is the
 *                           basename of the --gemini-dir's parent dir
 *   AGY_FAKE_ERROR_MODE     fallback mode: "ok" | "quota-once" | "quota-always" | "ineligible"
 *                           | "unknown-model" | "unknown-model-once" | "tos-disabled" | "tos-once"
 *   AGY_FAKE_QUOTA_MSG      quota error text (must carry "Resets in …")
 *   AGY_FAKE_RELEASE        a [[hold]] prompt finishes when this file exists
 *   AGY_FAKE_COMPACT_MODE   "fail" makes a standalone "/compact" prompt error
 *   AGY_FAKE_SUMMARY_MODE   "empty"|"fail" — the summary prompt's outcome
 *
 * Prompt markers: [[quota]] (prompt errors with quota text), [[hold]],
 * [[artifact]] (tool_call_update with artifact-path refusal), [[askperm]]
 * (session/request_permission that hangs until answered), [[die]] (exit),
 * [[unknown-model]] (prompt errors "Unknown model ID"), [[tos]] (prompt
 * errors with the Terms-of-Service disable text).
 *
 * `[[orphan {json}]]` at the end of a prompt scripts a turn that a background
 * command holds open (PLUG-632). A turn is {steps, end, error, deaf,
 * cancelDelayMs, onCancel, cancelError}: run `steps`, then finish (`end`),
 * fail (`error`) or hang until session/cancel; `deaf` never answers the
 * cancel, otherwise `onCancel` steps run and the prompt ends as cancelled (or
 * with `cancelError`). A step is {u: <session/update>, everyMs, times},
 * {sleep: ms}, {journal: true} (keep appending to this conversation's
 * brain/<id>/ transcript) or {ask: true} (hang on a permission request). The
 * marker's `nudges` list holds the same kind of turn for each
 * `[provider-agy:watchdog]` prompt that follows; the last one repeats. The
 * control key `compactTurn` scripts a standalone "/compact" the same way.
 *
 * Per-account model catalogs (spec §2.3): control key or env
 * `modelsByLabel` / `AGY_FAKE_MODELS_BY_LABEL` maps a label to
 * [["id","displayName"],...] entries. `agy --gemini-dir <home>/.gemini
 * models` prints them as TSV, session/new|load advertises them as the
 * model config option, and — when a label has an explicit entry —
 * session/set_config_option|set_model for a value outside the catalog
 * fails "Unknown model ID" the way real agy does.
 */
import { createInterface } from "node:readline";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const argv = process.argv.slice(2);
const geminiDir = argv.includes("--gemini-dir") ? argv[argv.indexOf("--gemini-dir") + 1] : null;
// `agy models` (no --gemini-dir) is addressed through HOME — the account
// homes live under a directory named `accounts`, everything else is direct.
const homeLabel = geminiDir
  ? basename(dirname(geminiDir))
  : basename(dirname(process.env.HOME ?? "")) === "accounts"
    ? basename(process.env.HOME)
    : "direct";
const modesByLabel = JSON.parse(process.env.AGY_FAKE_MODE_BY_LABEL ?? "{}");
const modeEnv = modesByLabel[homeLabel] ?? process.env.AGY_FAKE_ERROR_MODE ?? "ok";
// Dynamic modes ride a control file (children keep their spawn env):
// {"modeByLabel": {"a2": "quota-always"}, "compactMode": "fail", "summaryMode": "empty",
//  "startFailByLabel": {"m1": "validation"|"tos"|"generic"}, "loadFailByLabel": {"m1": ...}}
const controlFile = process.env.AGY_FAKE_CONTROL ?? null;
function control() {
  if (controlFile === null) return {};
  try { return JSON.parse(readFileSync(controlFile, "utf8")); } catch { return {}; }
}
// Sequential per-label failures — {"startFailByLabel": {"a1": ["generic","tos"]}}
// consumes one entry per answered request. Consumption is written back to the
// control file because every launch is a fresh fake process.
function takeFail(kind, label) {
  if (controlFile === null) return null;
  const c = control();
  const spec = c[kind]?.[label];
  if (spec === undefined) return null;
  if (!Array.isArray(spec)) return spec;
  if (spec.length === 0) return null;
  const value = spec[0];
  try {
    writeFileSync(controlFile, JSON.stringify({ ...c, [kind]: { ...c[kind], [label]: spec.slice(1) } }));
  } catch {}
  return value;
}
const transcript = process.env.AGY_FAKE_TRANSCRIPT ?? null;
const recordEnv = (process.env.AGY_FAKE_RECORD_ENV ?? "").split(",").filter(Boolean);
const releaseFile = process.env.AGY_FAKE_RELEASE ?? null;
const compactModeEnv = process.env.AGY_FAKE_COMPACT_MODE ?? "ok";
const summaryModeEnv = process.env.AGY_FAKE_SUMMARY_MODE ?? "ok";
const quotaMsg =
  process.env.AGY_FAKE_QUOTA_MSG ??
  "Quota exhausted for this account; retry later. Resets in 0h0m4s.";
const ineligibleMsg = "This account is not eligible for Antigravity. Verify your account. https://accounts.google.com/v3/signin/continue?fake=acp";

function writeFakeAcpServerLog(lines) {
  if (!geminiDir) return;
  const logDir = join(geminiDir, "antigravity-cli", "log");
  mkdirSync(logDir, { recursive: true });
  const file = join(logDir, `acp-server-20261216_185452-${process.pid}.log`);
  writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
}

function writeFakeAuthDeadLog() {
  writeFakeAcpServerLog([
    "I1216 18:54:52.290409     231 keyring.go:60] keyringAuth: loaded token, expiry=2026-12-16 18:32:52 +0800 WITA expired=true",
    "W1216 18:54:52.310474     231 browser.go:402] token refresh failed: oauth2: \"invalid_grant\" \"Token has been expired or revoked.\"",
    "I1216 18:54:52.310543      84 boot.go:103] Silent sign-in failed; session requests fail with auth_required until the client signs in.",
  ]);
}

function writeFakeAuthNetworkLog() {
  writeFakeAcpServerLog([
    "I1216 18:54:52.290409     231 keyring.go:60] keyringAuth: loaded token, expiry=2026-12-16 18:32:52 +0800 WITA expired=true",
    "W1216 18:54:52.310474     231 browser.go:402] token refresh failed due to network error: Post \"https://oauth2.googleapis.com/token\": dial tcp: lookup oauth2.googleapis.com: no such host",
    "W1216 18:54:52.310512     231 keyring.go:71] keyringAuth: token validation failed due to network error (token may still be valid): Post \"https://oauth2.googleapis.com/token\": dial tcp: lookup oauth2.googleapis.com: no such host",
    "I1216 18:54:52.310543      84 boot.go:103] Silent sign-in failed; session requests fail with auth_required until the client signs in.",
  ]);
}

const out = (v) => process.stdout.write(`${JSON.stringify(v)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const envRecord = {};
for (const k of recordEnv) envRecord[k] = process.env[k] ?? null;

let sessionCounter = 0;
let sessionId = null;
let seq = 0;
const record = (obj) => {
  if (transcript) appendFileSync(transcript, `${JSON.stringify({ home: homeLabel, __env: envRecord, ...obj })}\n`);
};

// Per-account model catalogs (spec §2.3): a label with an explicit entry
// serves exactly those ids — `agy models` prints them and model-set calls
// outside the list are refused with "Unknown model ID". Without an entry
// the fake stays permissive: everything is accepted.
const defaultCatalog = [{ id: "fake-model", displayName: "Fake Model" }];
function modelsByLabelMap() {
  const byLabel = control().modelsByLabel ?? JSON.parse(process.env.AGY_FAKE_MODELS_BY_LABEL ?? "null");
  return typeof byLabel === "object" && byLabel !== null ? byLabel : null;
}
function catalogFor(label) {
  const byLabel = modelsByLabelMap();
  if (byLabel !== null && Array.isArray(byLabel[label])) {
    return byLabel[label].map((e) =>
      Array.isArray(e)
        ? { id: e[0], displayName: e[1] ?? e[0] }
        : { id: e.id, displayName: e.displayName ?? e.id });
  }
  const tsv = control().modelsOut ?? process.env.AGY_FAKE_MODELS_OUT;
  if (typeof tsv === "string" && tsv.length > 0) {
    return tsv.split("\n").filter((l) => l.includes("\t")).map((l) => {
      const [id, ...rest] = l.split("\t");
      return { id, displayName: rest.join("\t") || id };
    });
  }
  return defaultCatalog;
}
function modelRefused(label, value) {
  const byLabel = modelsByLabelMap();
  if (byLabel === null || !Array.isArray(byLabel[label])) return false;
  return !catalogFor(label).some((e) => e.id === value);
}

// `agy models`: the account's catalog as TSV, one "id\tdisplayName" line
// per entry. Like real agy, --gemini-dir is only valid on `agy acp` —
// `--gemini-dir … models` prints usage to stderr and exits 2.
if (argv.includes("models")) {
  if (geminiDir !== null) {
    process.stderr.write(
      "usage: agy [-p <prompt>]\n" +
        "       agy models\n" +
        "       agy acp [--gemini-dir <dir>]\n" +
        "agy: --gemini-dir is only valid with the acp subcommand\n",
    );
    process.exit(2);
  }
  record({ __models: true });
  // modelsDelayMsByLabel: a slow `agy models` — lets a harness prove the
  // wrapper waits on an in-flight probe instead of racing past it. A
  // blocking sleep: the rest of this script must not run for `models`.
  const delayMs = (control().modelsDelayMsByLabel ?? {})[homeLabel];
  if (typeof delayMs === "number" && delayMs > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
  }
  const fail = control().modelsFailByLabel ?? {};
  if (fail[homeLabel] !== undefined) {
    const spec = fail[homeLabel];
    if (typeof spec === "object" && spec !== null) {
      if (typeof spec.releaseFile === "string" && spec.releaseFile.length > 0) {
        const deadline = Date.now() + (typeof spec.maxWaitMs === "number" ? spec.maxWaitMs : 15_000);
        const sab = new Int32Array(new SharedArrayBuffer(4));
        while (!existsSync(spec.releaseFile) && Date.now() < deadline) {
          Atomics.wait(sab, 0, 0, 25);
        }
      }
      if (typeof spec.delayMs === "number" && spec.delayMs > 0) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, spec.delayMs);
      }
      if (typeof spec.stderr === "string" && spec.stderr.length > 0) {
        process.stderr.write(spec.stderr);
      }
      if (typeof spec.stdout === "string" && spec.stdout.length > 0) {
        process.stdout.write(spec.stdout);
      }
      if (typeof spec.signal === "string" && spec.signal.length > 0) {
        process.kill(process.pid, spec.signal);
      }
      process.exit(typeof spec.exitCode === "number" ? spec.exitCode : 1);
    }
    process.stderr.write(`agy models: ${spec}\n`);
    process.exit(3);
  }
  const extraStderr = (control().modelsStderrByLabel ?? {})[homeLabel];
  if (typeof extraStderr === "string" && extraStderr.length > 0) {
    process.stderr.write(extraStderr);
  }
  for (const entry of catalogFor(homeLabel)) {
    process.stdout.write(`${entry.id}\t${entry.displayName}\n`);
  }
  process.exit(0);
}

// `agy --output-format json -p /usage`: per-account live quota probe.
// When `usageByLabel` (control file or `AGY_FAKE_USAGE_BY_LABEL` env) defines
// a response for `homeLabel`, print it; otherwise print `{}` and exit 0 so
// offline harnesses without `/usage` fixtures keep ledger marks untouched.
if (argv.includes("-p") && argv[argv.indexOf("-p") + 1] === "/usage") {
  const ctl = control();
  const usageMap =
    ctl.usageByLabel ?? JSON.parse(process.env.AGY_FAKE_USAGE_BY_LABEL ?? "null");
  if (ctl.recordUsageProbe === true) {
    record({ __usage: true });
  }
  const payload =
    usageMap !== null && typeof usageMap === "object" && usageMap[homeLabel] !== undefined
      ? usageMap[homeLabel]
      : {};
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.exit(0);
}

// Early death before session init (PLUG-373): an account home carrying
// `.fake-acp-early-exit` inside its .gemini dir makes `agy acp --gemini-dir`
// print the file's content to stderr and exit 1 — the spawn-time refusal
// shape (Verification Required / ToS / eligibility) that never reaches
// JSON-RPC. `agy models` is unaffected (it exits above).
const earlyExitFile =
  geminiDir !== null ? join(geminiDir, ".fake-acp-early-exit") : null;
if (earlyExitFile !== null && existsSync(earlyExitFile)) {
  try {
    process.stderr.write(readFileSync(earlyExitFile, "utf8"));
  } catch {}
  process.exit(1);
}

// `.fake-acp-silent-exit` (content: delay ms) — hold, then die writing
// NOTHING: the macOS-race shape where the bridge's exit error carries no
// stderr text and only the shim's own captured tail keeps the refusal.
const silentExitFile =
  geminiDir !== null ? join(geminiDir, ".fake-acp-silent-exit") : null;
if (silentExitFile !== null && existsSync(silentExitFile)) {
  const delayMs = Number(readFileSync(silentExitFile, "utf8").trim()) || 1500;
  await sleep(delayMs);
  process.exit(1);
}

// Optional startup stderr chatter (AGY_FAKE_STDERR_BANNER): lets harnesses
// prove the shim's per-spawn stderr file exists and its lifecycle cleanup.
if (process.env.AGY_FAKE_STDERR_BANNER) {
  process.stderr.write(`${process.env.AGY_FAKE_STDERR_BANNER}\n`);
}

const MODERN_MODES = [
  { id: "default", name: "Default" },
  { id: "accept-edits", name: "Accept Edits" },
  { id: "plan", name: "Plan" },
];
const LEGACY_MODES = [
  { id: "default", name: "Default" },
  { id: "auto_edit", name: "Auto Edit" },
  { id: "yolo", name: "Yolo" },
  { id: "plan", name: "Plan" },
];
const availableModesFor = () =>
  process.env.AGY_FAKE_LEGACY_MODES === "1" || control().legacyModes === true
    ? LEGACY_MODES
    : MODERN_MODES;
const omitModes = () =>
  process.env.AGY_FAKE_OMIT_MODES === "1" || control().omitModes === true;
const modes = {
  currentModeId: process.env.AGY_FAKE_INITIAL_MODE || "default",
};
const modesPayload = () => ({
  availableModes: availableModesFor(),
  currentModeId: modes.currentModeId,
});
const configOptionsFor = () => {
  const opts = [
    { id: "model", category: "model", type: "select",
      currentValue: catalogFor(homeLabel)[0]?.id ?? "fake-model",
      options: catalogFor(homeLabel).map((e) => ({ value: e.id, name: e.displayName })) },
    { id: "thought_level", category: "thought_level", type: "select", currentValue: "medium",
      options: [{ value: "low", name: "low" }, { value: "medium", name: "medium" }, { value: "high", name: "high" }] },
  ];
  if (!omitModes()) {
    opts.push({
      id: "mode",
      category: "mode",
      type: "select",
      currentValue: modes.currentModeId,
      options: availableModesFor().map((m) => ({ value: m.id, name: m.name })),
    });
  }
  return opts;
};

function sentinel(name) {
  return join(geminiDir ?? "/tmp", `.fake-acp-${name}`);
}
function once(name) {
  const f = sentinel(name);
  if (existsSync(f)) return false;
  try { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, "1"); } catch {}
  return true;
}

let usageTotal = 0;
async function runPrompt(id, text) {
  const ctl = control();
  const mode = ctl.modeByLabel?.[homeLabel] ?? ctl.errorMode ?? modeEnv;
  const compactMode = ctl.compactMode ?? compactModeEnv;
  const summaryMode = ctl.summaryMode ?? summaryModeEnv;
  const seedMode = ctl.seedMode ?? process.env.AGY_FAKE_SEED_MODE ?? "ok";
  const quotaMsg =
    ctl.quotaMsg ??
    process.env.AGY_FAKE_QUOTA_MSG ??
    "Quota exhausted for this account; retry later. Resets in 0h0m4s.";
  const replayable = ["agent_message_chunk","agent_thought_chunk","user_message_chunk","tool_call","tool_call_update","plan"];
  const upd = (update, record = true) => {
    if (record && replayable.includes(update.sessionUpdate)) replayed.push(update);
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
  };
  if (text === "/compact" && ctl.compactTurn !== undefined) {
    await runOrphanTurn(id, ctl.compactTurn, upd, usage);
    return;
  }
  if (!text.includes("[quota-rotation-handoff]")) {
    const at = text.indexOf("[[orphan ");
    if (at !== -1) {
      const script = JSON.parse(text.slice(at + 9, text.lastIndexOf("]]")));
      orphanNudges = script.nudges ?? [];
      await runOrphanTurn(id, script, upd, usage);
      return;
    }
    if (text.startsWith("[provider-agy:watchdog]") && orphanNudges.length > 0) {
      const turn = orphanNudges.length > 1 ? orphanNudges.shift() : orphanNudges[0];
      await runOrphanTurn(id, turn, upd, usage);
      return;
    }
  }
  if (text.includes("[[die]]")) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bye" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    await sleep(30);
    process.exit(0);
  }
  const promptFail = takeFail("promptFailByLabel", homeLabel);
  if (promptFail === "quota") {
    out({ jsonrpc: "2.0", id, error: { code: 429, message: quotaMsg } });
    return;
  }
  if (promptFail === "quota-no-reset") {
    out({ jsonrpc: "2.0", id, error: { code: 429, message: "429 Resource has been exhausted (rate limit exceeded)" } });
    return;
  }
  if (promptFail === "quota-text") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h43m16s.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (promptFail === "err-500") {
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "API error (attempt 1): INTERNAL (code 500): synthetic backend failure" } });
    return;
  }
  if (promptFail === "err-generic") {
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "synthetic uncategorized failure" } });
    return;
  }
  if (typeof promptFail === "object" && promptFail !== null && typeof promptFail.error === "string") {
    out({ jsonrpc: "2.0", id, error: { code: promptFail.code ?? -32000, message: promptFail.error } });
    return;
  }
  const replySpec = ctl.replyChunksByLabel?.[homeLabel] ?? ctl.replyChunks ?? null;
  if (
    replySpec !== null &&
    Array.isArray(replySpec.chunks) &&
    !(text.includes("[quota-rotation-handoff]") && replySpec.skipHandoff !== false)
  ) {
    for (const chunk of replySpec.chunks) {
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
    }
    if (replySpec.toolAfter) {
      upd({ sessionUpdate: "tool_call", toolCallId: "tc-chunks-after", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "echo ok" } });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-chunks-after", status: "completed", rawOutput: "ok" });
      if (typeof replySpec.afterToolText === "string" && replySpec.afterToolText.length > 0) {
        upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: replySpec.afterToolText } });
      }
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[hold-then-quota]]")) {
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (cancelled) break;
      if (releaseFile && existsSync(releaseFile)) break;
      if (Date.now() > deadline) break;
      await sleep(20);
    }
    out({ jsonrpc: "2.0", id, error: { code: 429, message: quotaMsg } });
    return;
  }
  if (!text.includes("[quota-rotation-handoff]") && text.includes("[[err-500]]")) {
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "API error (attempt 1): INTERNAL (code 500): synthetic backend failure" } });
    return;
  }
  if (!text.includes("[quota-rotation-handoff]") && text.includes("[[err-generic]]")) {
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "synthetic uncategorized failure" } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    text.includes("[[stream-then-quota]]")
  ) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial work before quota" } });
    out({ jsonrpc: "2.0", id, error: { code: 429, message: quotaMsg } });
    return;
  }
  if (text.trimStart().startsWith("[[quota]]") || mode === "quota-always" || (mode === "quota-once" && once("q"))) {
    out({ jsonrpc: "2.0", id, error: { code: 429, message: quotaMsg } });
    return;
  }
  if (text.includes("[[unknown-model]]") || mode === "unknown-model" || (mode === "unknown-model-once" && once("um"))) {
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: `Unknown model ID: "${catalogFor(homeLabel)[0]?.id ?? "fake-model"}"` } });
    return;
  }
  if (text.includes("[[tos]]") || mode === "tos-disabled" || (mode === "tos-once" && once("tos"))) {
    out({ jsonrpc: "2.0", id, error: { code: 403, message: "This service has been disabled in this account for violation of Terms of Service." } });
    return;
  }
  // §2.3 п.11: real agy reports 403 VALIDATION_REQUIRED as ordinary agent
  // text ("⚠ Verification Required") and still closes the turn cleanly —
  // the wrapper must swallow it, park the account and move the thread.
  if (text.includes("[[validation]]") || mode === "validation" || (mode === "validation-once" && once("val"))) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Verification Required" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  // Same refusal for the Claude/GPT bucket ("3p"), different wording.
  if (text.includes("[[quota-text-3p]]") || mode === "quota-text-3p") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 148h27m11s.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  // §2.3 п.13: real agy reports an exhausted quota window the same way —
  // one line of agent text with the reset countdown, turn closed cleanly.
  if (text.includes("[[quota-text]]") || mode === "quota-text" || (mode === "quota-text-once" && once("qt"))) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h43m16s.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  // §2.3 п.11 (ревизия 13.1): the same refusal as a hard 403 — arrives as
  // a JSON-RPC error (session/prompt or session/new), not agent text.
  if (text.includes("[[validation-error]]") || mode === "validation-error" || (mode === "validation-error-once" && once("ve"))) {
    out({ jsonrpc: "2.0", id, error: { code: 403, message: "PERMISSION_DENIED: VALIDATION_REQUIRED — Verify your account to continue" } });
    return;
  }
  // §2.3 п.11 (ревизия 13.1): the marker as the turn's SECOND agent text
  // segment — ordinary prose, a tool call (which closes the first text
  // stream), then "⚠ Verification Required" on the same agent message.
  if (mode === "validation-second-segment") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working on it" } });
    upd({ sessionUpdate: "tool_call", toolCallId: "tc-vseg", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "ls" } });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-vseg", status: "completed", rawOutput: "ok" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Verification Required" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (mode === "ineligible" && once("inel")) {
    out({ jsonrpc: "2.0", id, error: { code: 403, message: ineligibleMsg } });
    return;
  }
  if (mode === "auth-dead") {
    writeFakeAuthDeadLog();
    out({ jsonrpc: "2.0", id, error: { code: 401, message: "Authentication required" } });
    return;
  }
  if (mode === "auth-network") {
    writeFakeAuthNetworkLog();
    out({ jsonrpc: "2.0", id, error: { code: 401, message: "Authentication required" } });
    return;
  }
  // §2.3 п.11 & п.13 (ревизия 35 — PLUG-613): license refusal #3501
  const licenseMsg =
    ctl.licenseMsg ??
    "SUBSCRIPTION_REQUIRED: You do not have a valid license of this product (#3501)";
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[license-error]]") ||
      mode === "license-error" ||
      (mode === "license-error-once" && once("le")))
  ) {
    out({ jsonrpc: "2.0", id, error: { code: 403, message: licenseMsg } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[license-text]]") ||
      mode === "license-text" ||
      (mode === "license-text-once" && once("lt")))
  ) {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ You do not have a valid license of this product. Please check your subscription (#3501)",
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[license-text-chunked]]") || mode === "license-text-chunked")
  ) {
    for (const chunk of [
      "\n",
      "⚠ ",
      "You do not have ",
      "a valid license of this product. ",
      "Please check your plan ",
      "(#3501)",
      "\n",
    ]) {
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[license-text-chunked-space]]") || mode === "license-text-chunked-space")
  ) {
    for (const chunk of [
      "\n",
      "⚠ ",
      "You do not have ",
      "a valid license of this product ",
      "(#3501)",
      "\n",
    ]) {
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } });
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[license-second-segment]]") || mode === "license-second-segment")
  ) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working before license refusal" } });
    upd({ sessionUpdate: "tool_call", toolCallId: "tc-lseg", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "ls" } });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-lseg", status: "completed", rawOutput: "ok" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ You do not have a valid license of this product (#3501)\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[license-quote-prose]]")) {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: 'Users reported "You do not have a valid license of this product (#3501)" when #3501 happens.',
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[license-marker-multiline]]")) {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ You do not have a valid license of this product (#3501)\nHere is why this error happens.",
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[license-marker-no-code]]")) {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ You do not have a valid license of this product. Please check your plan.",
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[license-marker-over600]]")) {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: `⚠ You do not have a valid license of this product. ${"x".repeat(580)} (#3501)`,
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[license-marker-followed-by-tool]]")) {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ You do not have a valid license of this product (#3501)",
      },
    });
    upd({ sessionUpdate: "tool_call", toolCallId: "tc-lfp", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "echo ok" } });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-lfp", status: "completed", rawOutput: "ok" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " AFTER-TOOL-OK" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (/(?:^|\n)\s*\/compact\s*$/u.test(text) && compactMode === "license") {
    out({ jsonrpc: "2.0", id, error: { code: 403, message: licenseMsg } });
    return;
  }
  if (/(?:^|\n)\s*\/compact\s*$/u.test(text) && compactMode === "fail") {
    out({ jsonrpc: "2.0", id, error: { code: 500, message: "API error (attempt 1): INTERNAL (code 500): cannot compact" } });
    return;
  }
  if (text.includes("[compaction-fallback]") && summaryMode === "license-text") {
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ You do not have a valid license of this product (#3501)",
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[compaction-fallback]") && summaryMode === "license-error") {
    out({ jsonrpc: "2.0", id, error: { code: 403, message: licenseMsg } });
    return;
  }
  if (
    (text.includes("[compaction-handoff]") || text.includes("[compaction-memo]")) &&
    (ctl.seedFailByLabel?.[homeLabel] === "license-text" || seedMode === "license-text")
  ) {
    if (controlFile !== null && seedMode === "license-text") {
      try {
        const c = JSON.parse(readFileSync(controlFile, "utf8"));
        c.seedMode = "ok";
        writeFileSync(controlFile, JSON.stringify(c));
      } catch {}
    }
    upd({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "⚠ You do not have a valid license of this product (#3501)",
      },
    });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    (text.includes("[compaction-handoff]") || text.includes("[compaction-memo]")) &&
    (ctl.seedFailByLabel?.[homeLabel] === "license-error" || seedMode === "license-error")
  ) {
    if (controlFile !== null && seedMode === "license-error") {
      try {
        const c = JSON.parse(readFileSync(controlFile, "utf8"));
        c.seedMode = "ok";
        writeFileSync(controlFile, JSON.stringify(c));
      } catch {}
    }
    out({ jsonrpc: "2.0", id, error: { code: 403, message: licenseMsg } });
    return;
  }
  if (text.includes("[compaction-fallback]") && summaryMode === "fail") {
    out({ jsonrpc: "2.0", id, error: { code: 500, message: "API error (attempt 1): INTERNAL (code 500): summary failed" } });
    return;
  }
  if (text.includes("[compaction-fallback]") && summaryMode === "quota") {
    out({ jsonrpc: "2.0", id, error: { code: 429, message: quotaMsg } });
    return;
  }
  if (text.includes("[compaction-fallback]") && summaryMode === "quota-text") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h43m16s.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[quota-chunked]]") || mode === "quota-chunked")
  ) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Individual " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "quota reached. Please upgrade your subscription to increase your limits. Resets in 127h43m16s.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    !text.includes("[quota-rotation-handoff]") &&
    (text.includes("[[validation-chunked]]") || mode === "validation-chunked")
  ) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Verification " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Required\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[divergence-chunked]]") || mode === "divergence-chunked") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Note: here is normal answer" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (
    (text.includes("[compaction-handoff]") || text.includes("[compaction-memo]")) &&
    (seedMode === "err-500" || seedMode === "err-500-always")
  ) {
    if (controlFile !== null && seedMode === "err-500") {
      try {
        const c = JSON.parse(readFileSync(controlFile, "utf8"));
        c.seedMode = "ok";
        writeFileSync(controlFile, JSON.stringify(c));
      } catch {}
    }
    out({ jsonrpc: "2.0", id, error: { code: -32000, message: "API error (attempt 1): INTERNAL (code 500): seed failed" } });
    return;
  }
  if (
    (text.includes("[compaction-handoff]") || text.includes("[compaction-memo]")) &&
    seedMode === "quota"
  ) {
    if (controlFile !== null) {
      try {
        const c = JSON.parse(readFileSync(controlFile, "utf8"));
        c.seedMode = "ok";
        writeFileSync(controlFile, JSON.stringify(c));
      } catch {}
    }
    out({ jsonrpc: "2.0", id, error: { code: 429, message: quotaMsg } });
    return;
  }
  if (text.includes("[[quota-followed-by-tool]]") || mode === "quota-followed-by-tool") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached" } });
    upd({ sessionUpdate: "tool_call", toolCallId: "tc-follow", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "echo ok" } });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-follow", status: "completed", rawOutput: "ok" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "finished" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[quota-marker-tool-text]]") || mode === "quota-marker-tool-text") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached. Resets in 1h." } });
    upd({ sessionUpdate: "tool_call", toolCallId: "tc-follow", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "echo ok" } });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-follow", status: "completed", rawOutput: "ok" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " AUDIT-FINAL-ANSWER" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[multiline-after-marker]]") || mode === "multiline-after-marker") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached\nHere is line 2 explaining something" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[steer-marker]]") || mode === "steer-marker") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached" } });
    for (let i = 0; i < 50; i++) {
      if (cancelled) break;
      await sleep(100);
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[stop-marker]]") || mode === "stop-marker") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ Individual quota reached" } });
    for (let i = 0; i < 50; i++) {
      if (cancelled) break;
      await sleep(100);
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[normal-stop]]") || mode === "normal-stop") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "normal partial answer" } });
    for (let i = 0; i < 50; i++) {
      if (cancelled) break;
      await sleep(50);
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn", usage: usage() } });
    return;
  }
  // §2.3 п. 15 (ревизия 19 — PLUG-354): agy interrupted stream modes
  if (text.includes("[[interrupted-chunked-tool]]") || mode === "interrupted-chunked-tool") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The stream was interrupted. " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Please continue the task you were working on." } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n" } });
    upd({ sessionUpdate: "tool_call", toolCallId: "tc-int1", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "echo ok" } });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-int1", status: "completed", rawOutput: "ok" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done after tool." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-same-segment-prose]]") || mode === "interrupted-same-segment-prose") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ The stream was interrupted. Please continue the task you were working on.\n" } });
    upd({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking after interruption" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continuing with task execution now." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-glued-chunk]]") || mode === "interrupted-glued-chunk") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ The stream was " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "interrupted. Please continue the task you were working on.\nAnd here is the actual response glued directly." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-steer-buffered]]") || mode === "interrupted-steer-buffered") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ The stream was interrupted. Please continue the task you were working on." } });
    for (let i = 0; i < 50; i++) {
      if (cancelled) break;
      await sleep(50);
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-no-continuation]]") || mode === "interrupted-no-continuation") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ The stream was interrupted. Please continue the task you were working on.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-prose-visible]]") || mode === "interrupted-prose-visible") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Analysis:\n⚠ The stream was interrupted. Please continue the task you were working on.\nThis was a quote from the log." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-preserve-prior-text]]") || mode === "interrupted-preserve-prior-text") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Prior text before steer.\n" } });
    for (let i = 0; i < 50; i++) {
      if (cancelled) break;
      await sleep(50);
    }
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ The stream was interrupted. Please continue the task you were working on.\n" } });
    upd({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "re-thinking" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Continuing after steer." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[quota-in-prose-chunked]]") || mode === "quota-in-prose-chunked") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Here is the log line I saw:\n" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h0m0s.\n" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[interrupted-in-prose-chunked]]") || mode === "interrupted-in-prose-chunked") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Analysis log:\n" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ The stream was interrupted. Please continue the task you were working on.\n" } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\nThis is normal prose continuing after quote." } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("steered input") || text.includes("STEER-ANSWER")) {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "STEER-ANSWER" } });
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  if (text.includes("[[askperm]]")) {
    const rid = `perm-${++seq}`;
    out({ jsonrpc: "2.0", id: rid, method: "session/request_permission",
      params: { sessionId, toolCall: { toolCallId: "tc-1", title: "run it" },
        options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } });
    pendingPerm.set(rid, () => finish());
    return; // answered when the permission response arrives
  }
  await finish();
  async function finish() {
    upd({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    upd({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking about: ${text.slice(-40)}` } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer to ${text.slice(-60)}` } });
    if (text.includes("[[artifact]]")) {
      upd({ sessionUpdate: "tool_call", toolCallId: "tc-art", title: "write_to_file", kind: "edit", status: "in_progress" });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-art", status: "failed",
        content: [{ type: "content", content: { type: "text", text: `${process.cwd()}/out.txt is not a valid artifact path; artifacts must be in ~/.gemini/antigravity-cli/brain/x/` } }] });
    }
    if (text.includes("[[artifact-read-fp]]")) {
      upd({ sessionUpdate: "tool_call", toolCallId: "tc-rfp", title: "read_file", kind: "read", status: "in_progress" });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-rfp", status: "completed",
        content: [{ type: "content", content: { type: "text", text: `${process.cwd()}/fp1.txt is not a valid artifact path; artifacts must be in ~/.gemini/antigravity-cli/brain/x/` } }] });
      upd({ sessionUpdate: "tool_call", toolCallId: "tc-efp", title: "run_command", kind: "execute", status: "in_progress" });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-efp", status: "failed",
        rawOutput: `${process.cwd()}/fp2.txt is not a valid artifact path; artifacts must be in ~/.gemini/antigravity-cli/brain/x/` });
      upd({ sessionUpdate: "tool_call", toolCallId: "tc-pfp", title: "write_to_file", kind: "edit", status: "in_progress" });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-pfp", status: "failed",
        rawOutput: `quoted comment: something is not a valid artifact path without suffix` });
    }
    if (text.includes("[[artifact-loop]]") || (text.includes("/loop.txt on disk now") && once("art-loop-nudge"))) {
      upd({ sessionUpdate: "tool_call", toolCallId: `tc-art-loop-${++seq}`, title: "write_to_file", kind: "edit", status: "in_progress" });
      upd({ sessionUpdate: "tool_call_update", toolCallId: `tc-art-loop-${seq}`, status: "failed",
        content: [{ type: "content", content: { type: "text", text: `${"x".repeat(2400)}\nArtifactMetadata was provided but ${process.cwd()}/loop.txt is not a valid artifact path; artifacts must be in ~/.gemini/antigravity-cli/brain/x/` } }] });
    }
    if (text.includes("[[tool]]")) {
      upd({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "ls" } });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: "ok" });
    }
    if (text.includes("[[hold]]")) {
      const deadline = Date.now() + 30_000;
      for (;;) {
        if (cancelled) break;
        if (releaseFile && existsSync(releaseFile)) break;
        if (Date.now() > deadline) break;
        await sleep(20);
      }
    }
    if (summaryMode === "empty" && text.startsWith("[compaction-fallback]")) {
      // empty summary reply
    } else {
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " done" } });
    }
    out({ jsonrpc: "2.0", id, result: { stopReason: cancelled ? "cancelled" : "end_turn", usage: usage() } });
  }
  function usage() {
    usageTotal += 100;
    return { inputTokens: usageTotal, outputTokens: 10, thoughtTokens: 5, cachedReadTokens: 40, totalTokens: usageTotal + 55 };
  }
}

let orphanNudges = [];
async function runOrphanTurn(id, turn, upd, usage) {
  record({ __orphanPid: process.pid });
  const run = async (steps, stoppable) => {
    for (const step of steps ?? []) {
      for (let i = 0; i < (step.times ?? 1); i += 1) {
        if (stoppable && cancelled) return;
        if (step.u) upd(step.u);
        if (step.sleep ?? step.everyMs) await sleep(step.sleep ?? step.everyMs);
      }
      if (step.journal) {
        const logs = join(geminiDir, "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
        mkdirSync(logs, { recursive: true });
        const append = () => { try { appendFileSync(join(logs, "transcript.jsonl"), "{}\n"); } catch {} };
        append();
        setInterval(append, 20).unref();
      }
      if (step.ask) {
        out({ jsonrpc: "2.0", id: `perm-${++seq}`, method: "session/request_permission",
          params: { sessionId, toolCall: { toolCallId: "tc-ask", title: "run it" },
            options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } });
      }
    }
  };
  await run(turn.steps, true);
  if (turn.error) {
    out({ jsonrpc: "2.0", id, error: turn.error });
    return;
  }
  if (turn.end && !cancelled) {
    out({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: usage() } });
    return;
  }
  while (!cancelled || turn.deaf) await sleep(10);
  await sleep(turn.cancelDelayMs ?? 0);
  await run(turn.onCancel, false);
  if (turn.cancelError) {
    out({ jsonrpc: "2.0", id, error: turn.cancelError });
    return;
  }
  out({ jsonrpc: "2.0", id, result: { stopReason: "cancelled", usage: usage() } });
}

const replayed = [];
const pendingPerm = new Map();
let cancelled = false;
let setModelDriftFail = null;
let setModelDriftCalls = 0;
// Lifecycle (spec §12.4): die with the owner — stdin EOF, a signal, or a
// reparented ppid (owner died, init/systemd adopted us) all end the fake.
const ownerPpid = process.ppid;
setInterval(() => {
  if (process.ppid !== ownerPpid) process.exit(0);
}, 1_500).unref();
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => process.exit(0));
}
const rlFake = createInterface({ input: process.stdin, crlfDelay: Infinity });
rlFake.on("close", () => process.exit(0));
rlFake.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  record(msg);
  if (pendingPerm.has(msg.id)) { pendingPerm.get(msg.id)(); pendingPerm.delete(msg.id); return; }
  if (msg.method === undefined) return;
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize":
      if (control().exitOnInit === true) {
        process.exit(1);
      }
      out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false }, sessionCapabilities: {} },
        authMethods: [] } });
      return;
    case "session/new": {
      const newCtl = control();
      if (typeof newCtl.recordShimFilesDir === "string") {
        try {
          record({ __shimFiles: readdirSync(newCtl.recordShimFilesDir).sort() });
        } catch {}
      }
      const startDelayMs =
        Number(newCtl.startDelayMsByLabel?.[homeLabel] ?? newCtl.sessionNewDelayMs ?? 0);
      const finishSessionNew = () => {
        const startFail = takeFail("startFailByLabel", homeLabel);
        const startQuotaMsg =
          control().quotaMsg ??
          process.env.AGY_FAKE_QUOTA_MSG ??
          "Quota exhausted for this account; retry later. Resets in 2h30m.";
        if (typeof startFail === "object" && startFail !== null && typeof startFail.error === "string") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: startFail.code ?? 403, message: startFail.error } });
          return;
        }
        if (startFail === "quota") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: startQuotaMsg } });
          return;
        }
        if (startFail === "license") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "SUBSCRIPTION_REQUIRED: You do not have a valid license of this product (#3501)" } });
          return;
        }
        if (startFail === "validation") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "PERMISSION_DENIED: VALIDATION_REQUIRED — Verify your account to continue" } });
          return;
        }
        if (startFail === "tos") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "This service has been disabled in this account for violation of Terms of Service." } });
          return;
        }
        if (startFail === "auth-dead") {
          writeFakeAuthDeadLog();
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
          return;
        }
        if (startFail === "auth-network") {
          writeFakeAuthNetworkLog();
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
          return;
        }
        if (startFail) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `injected session/new failure (${startFail})` } });
          return;
        }
        if ((control().modeByLabel?.[homeLabel] ?? control().errorMode ?? modeEnv) === "validation-error") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "PERMISSION_DENIED: VALIDATION_REQUIRED — Verify your account to continue" } });
          return;
        }
        sessionId = `fake-acp-${++sessionCounter}-${homeLabel}`;
        const newResult = { sessionId, configOptions: configOptionsFor() };
        if (!omitModes()) newResult.modes = modesPayload();
        out({ jsonrpc: "2.0", id: msg.id, result: newResult });
      };
      if (Number.isFinite(startDelayMs) && startDelayMs > 0) {
        setTimeout(finishSessionNew, startDelayMs);
      } else {
        finishSessionNew();
      }
      return;
    }
    case "session/load": {
      const loadDelayMs =
        Number(control().loadDelayMsByLabel?.[homeLabel] ?? control().sessionLoadDelayMs ?? 0);
      const finishSessionLoad = () => {
        const loadFail = takeFail("loadFailByLabel", homeLabel);
        const loadQuotaMsg =
          control().quotaMsg ??
          process.env.AGY_FAKE_QUOTA_MSG ??
          "Quota exhausted for this account; retry later. Resets in 2h30m.";
        if (typeof loadFail === "object" && loadFail !== null && typeof loadFail.error === "string") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: loadFail.code ?? 403, message: loadFail.error } });
          return;
        }
        if (loadFail === "quota") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: loadQuotaMsg } });
          return;
        }
        if (loadFail === "license") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "SUBSCRIPTION_REQUIRED: You do not have a valid license of this product (#3501)" } });
          return;
        }
        if (loadFail === "validation") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "PERMISSION_DENIED: VALIDATION_REQUIRED — Verify your account to continue" } });
          return;
        }
        if (loadFail === "tos") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 403, message: "This service has been disabled in this account for violation of Terms of Service." } });
          return;
        }
        if (loadFail === "auth-dead") {
          writeFakeAuthDeadLog();
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
          return;
        }
        if (loadFail === "auth-network") {
          writeFakeAuthNetworkLog();
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
          return;
        }
        if (loadFail) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `injected session/load failure (${loadFail})` } });
          return;
        }
        if (typeof p.sessionId !== "string" || !p.sessionId.startsWith("fake-")) {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `no such session ${p.sessionId}` } });
          return;
        }
        sessionId = p.sessionId;
        const loadCtl = control();
        if (typeof loadCtl.loadModeId === "string" && loadCtl.loadModeId.length > 0) {
          modes.currentModeId = loadCtl.loadModeId;
        } else if (loadCtl.resetModeOnLoad === true) {
          modes.currentModeId = "default";
        }
        const loadResult = { configOptions: configOptionsFor() };
        if (!omitModes()) loadResult.modes = modesPayload();
        const driftFail = takeFail("setModelDriftFailByLabel", homeLabel);
        if (driftFail !== null) {
          setModelDriftFail = driftFail;
          setModelDriftCalls = 0;
          loadResult.configOptions = loadResult.configOptions.filter((o) => o.id !== "model");
          loadResult.models = {
            currentModelId: "drifted-model",
            availableModels: catalogFor(homeLabel).map((e) => ({
              modelId: e.id,
              name: e.displayName,
            })),
          };
        } else {
          setModelDriftFail = null;
          setModelDriftCalls = 0;
        }
        out({ jsonrpc: "2.0", id: msg.id, result: loadResult });
        // Real agy answers session/load mid-replay: the stored history keeps
        // streaming as session/update notifications after the response.
        const replay = replayed.splice(0);
        setImmediate(() => { for (const u of replay) out({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } }); });
      };
      if (Number.isFinite(loadDelayMs) && loadDelayMs > 0) {
        setTimeout(finishSessionLoad, loadDelayMs);
      } else {
        finishSessionLoad();
      }
      return;
    }
    case "session/set_mode": {
      const setModeCtl = control();
      const hang =
        process.env.AGY_FAKE_SET_MODE_HANG === "1" || setModeCtl.setModeHang === true;
      if (hang) {
        return;
      }
      const delayRaw = setModeCtl.setModeDelayMs ?? process.env.AGY_FAKE_SET_MODE_DELAY_MS;
      const delayMs =
        delayRaw !== undefined && delayRaw !== null && delayRaw !== "" ? Number(delayRaw) : 0;
      const forcedErr = setModeCtl.setModeError ?? process.env.AGY_FAKE_SET_MODE_ERROR ?? null;
      const answerSetMode = () => {
        const modeId = p.modeId;
        if (forcedErr) {
          const message = typeof forcedErr === "string" ? forcedErr : `Unknown mode: ${modeId}`;
          record({ __setModeDone: true, id: msg.id, modeId, ok: false });
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message } });
          return;
        }
        const valid =
          typeof modeId === "string" && availableModesFor().some((m) => m.id === modeId);
        if (!valid) {
          record({ __setModeDone: true, id: msg.id, modeId, ok: false });
          out({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: `Unknown mode: ${modeId}` },
          });
          return;
        }
        modes.currentModeId = modeId;
        record({ __setModeDone: true, id: msg.id, modeId, ok: true });
        out({ jsonrpc: "2.0", id: msg.id, result: {} });
      };
      if (Number.isFinite(delayMs) && delayMs > 0) {
        setTimeout(answerSetMode, delayMs);
      } else {
        answerSetMode();
      }
      return;
    }
    case "session/set_config_option":
    case "session/set_model": {
      if (msg.method === "session/set_model" && setModelDriftFail !== null) {
        setModelDriftCalls += 1;
        if (setModelDriftCalls === 1) {
          out({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              models: {
                currentModelId: "drifted-model",
                availableModels: catalogFor(homeLabel).map((e) => ({
                  modelId: e.id,
                  name: e.displayName,
                })),
              },
            },
          });
          return;
        }
        const failSpec = setModelDriftFail;
        setModelDriftFail = null;
        const activeQuotaMsg = control().quotaMsg ?? quotaMsg;
        if (failSpec === "quota") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: activeQuotaMsg } });
        } else if (failSpec === "err-generic") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "synthetic set_model failure" } });
        } else if (typeof failSpec === "object" && failSpec !== null && typeof failSpec.error === "string") {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: failSpec.code ?? -32000, message: failSpec.error } });
        } else {
          out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: String(failSpec) } });
        }
        return;
      }
      const configId = msg.method === "session/set_config_option" ? p.configId : "model";
      const value =
        msg.method === "session/set_config_option"
          ? p.value
          : (p.modelId ?? p.model ?? p.value);
      if (configId === "model" && typeof value === "string" && modelRefused(homeLabel, value)) {
        out({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `Unknown model ID: "${value}"` } });
        return;
      }
      out({ jsonrpc: "2.0", id: msg.id, result: { configOptions: configOptionsFor() } });
      return;
    }
    case "session/prompt": {
      const text = (p.prompt ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
      cancelled = false;
      void runPrompt(msg.id, text);
      return;
    }
    case "session/cancel":
      cancelled = true;
      if (msg.id !== undefined) {
        out({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
      return;
    case "authenticate":
      out({ jsonrpc: "2.0", id: msg.id, result: {} });
      return;
    default:
      out({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown ${msg.method}` } });
  }
});
