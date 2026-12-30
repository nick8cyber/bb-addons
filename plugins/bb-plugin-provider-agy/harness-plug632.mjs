/**
 * Acceptance harness for PLUG-632 (provider-agy: the orphaned-command watchdog
 * and the run_command/manage_task guide, spec provider-agy-acp §14, criteria
 * docs/specs/acceptance/PLUG-635.md):
 *   A1–A7   the reminder        B1–B9  the stop, the barrier and the replay
 *   C1–C10  hands off           D1–D2  the guide
 *
 * Strictly offline, synthetic labels only. Every scenario runs in a process
 * of its own (env, stdout, timers and module state are process-wide), a few
 * at once. Whatever must happen is polled for; only "nothing happens" waits a
 * fixed time — ten idle thresholds.
 *
 * Thresholds are 150/100 ms. A scenario raises one of them only where the
 * tick must not win a race against a live fake process on a loaded host.
 * Usage: node harness-plug632.mjs   (or PLUG632_ONLY=A1,B5 node …;
 * PLUG632_JOBS=<n> changes how many run at once)
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

installTeardown();

const say = (...a) => process.stderr.write(`${a.join(" ")}\n`);
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSetInterval = globalThis.setInterval;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));
const T = "thr_demo";
const IDLE = 150;
const GRACE = 100;
/** Long enough to never run out while a fake process is answering. */
const PATIENT = 30_000;

const scenarios = [];
const scenario = (id, run) => scenarios.push({ id, run });
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push([name, Boolean(ok)]);
  say(`${ok ? "pass" : "FAIL"} ${name}${!ok && detail !== "" ? ` ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
};
const same = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), { got, want });

const pure = await import(new URL("./src/orphan-watchdog.ts", import.meta.url).href);

// ---------------------------------------------------------------------------
// Scripted turns (see `[[orphan {json}]]` in fake-agy-acp.mjs)
// ---------------------------------------------------------------------------

const BANNER = "⚠ The stream was interrupted. Please continue the task you were working on.";
const NUDGE = (ids) =>
  `[provider-agy:watchdog] Turn has been idle with unfinished background command(s) (${ids}) holding the turn open. Check manage_task and kill any hung non-daemon command, or continue if intentional.`;

const text = (t) => ({ u: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } } });
const thought = (t) => ({ u: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: t } } });
const command = (id) => ({ u: { sessionUpdate: "tool_call", toolCallId: id, title: "run_command", kind: "execute", status: "in_progress", rawInput: { command: "tail -n 5" } } });
const tool = (id, name) => ({ u: { sessionUpdate: "tool_call", toolCallId: id, name, title: name, kind: "other", status: "in_progress" } });
const done = (id, extra = {}) => ({ u: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: "ok", ...extra } });
const usage = { u: { sessionUpdate: "usage_update", used: 100, size: 1000 } };
const reasoningOpen = (id) => ({ u: { sessionUpdate: "tool_call", toolCallId: id, title: "think", kind: "think", status: "in_progress" } });
const reasoningClose = (id) => ({ u: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" } });
const script = (turn) => `do the task [[orphan ${JSON.stringify(turn)}]]`;
const HUNG = [command("cmd-1"), text("working on it")];
/** The agent that never answers a cancel. */
const deaf = script({ steps: HUNG, deaf: true });
const QUOTA = { code: 429, message: "Quota exhausted; retry later. Resets in 10m0s." };

// ---------------------------------------------------------------------------
// The bridge under test
// ---------------------------------------------------------------------------

/**
 * Timers of the built bundle: `remap` shortens a delay, `hold` keeps the
 * callbacks of a delay until the scenario fires them.
 */
function patchTimers({ remap = {}, hold = [] }) {
  const held = new Map(hold.map((ms) => [ms, []]));
  globalThis.setTimeout = (fn, ms, ...args) => {
    const list = held.get(ms);
    if (list !== undefined) {
      const entry = { run: () => fn(...args), ref: () => entry, unref: () => entry, hasRef: () => false };
      list.push(entry);
      return entry;
    }
    return realSetTimeout(fn, remap[ms] ?? ms, ...args);
  };
  globalThis.clearTimeout = (timer) => {
    for (const list of held.values()) {
      const at = list.indexOf(timer);
      if (at !== -1) list.splice(at, 1);
    }
    realClearTimeout(timer);
  };
  return {
    waiting: (ms) => held.get(ms).length,
    fire: (ms) => { for (const entry of held.get(ms).splice(0)) entry.run(); },
  };
}

const STOP_TIMEOUT = 15_000;
const CANCEL_TIMEOUT = 4_000;
const STOPPING_TTL = 10_000;
let creqs = 0;
const creq = () => {
  const alphabet = "23456789abcdefghijkmnpqrstuvwxyz";
  creqs += 1;
  return `creq_aaaaaaaa${alphabet[Math.floor(creqs / 32) % 32]}${alphabet[creqs % 32]}`;
};
const readText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

async function openBridge(tag, opts = {}) {
  const {
    labels = ["a1"],
    idle = IDLE,
    grace = GRACE,
    timers = { remap: { [CANCEL_TIMEOUT]: 300 } },
    control = {},
    conversations = {},
  } = opts;
  const root = trackedMkdtemp(join(tmpdir(), "agy-plug632-"));
  const ws = join(root, "ws");
  mkdirSync(ws);
  const transcriptPath = join(root, "transcript.ndjson");
  const controlPath = join(root, "control.json");
  const releasePath = join(root, "release.flag");
  const accounts = {};
  for (const [i, label] of labels.entries()) {
    const cli = join(root, "accounts", label, ".gemini", "antigravity-cli");
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "antigravity-oauth-token"), '{"auth_method":"consumer"}\n');
    accounts[label] = { cooldownUntilMs: 0, lastUsedMs: 0, lastError: null, priority: 30 - i };
  }
  writeFileSync(join(root, "accounts-state.json"), JSON.stringify({ accounts }));
  writeFileSync(join(root, "conversations-state.json"), JSON.stringify({ conversations }));
  writeFileSync(controlPath, JSON.stringify(control));
  const bin = join(root, "agy-bin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fake-agy-acp.mjs", import.meta.url))}" "$@"\n`);
  chmodSync(bin, 0o755);
  Object.assign(process.env, {
    AGY_PATH: bin,
    AGY_TRANSPORT: "acp",
    AGY_CLIPROXY: "0",
    AGY_QUOTA_PROBE: "0",
    AGY_BRIDGE_DATA_DIR: root,
    AGY_FAKE_TRANSCRIPT: transcriptPath,
    AGY_FAKE_CONTROL: controlPath,
    AGY_FAKE_RELEASE: releasePath,
    AGY_ORPHAN_COMMAND_IDLE_MS: String(idle),
    AGY_ORPHAN_COMMAND_GRACE_MS: String(grace),
  });
  const clock = patchTimers(timers);
  /** Periods of the intervals the bridge starts, and which are cleared. */
  const intervals = [];
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = realSetInterval(fn, ms, ...args);
    intervals.push({ ms, handle });
    return handle;
  };

  const messages = [];
  const hooks = [];
  const write = process.stdout.write.bind(process.stdout);
  let tail = "";
  process.stdout.write = (chunk) => {
    tail += chunk.toString();
    for (let nl = tail.indexOf("\n"); nl !== -1; nl = tail.indexOf("\n")) {
      const line = tail.slice(0, nl);
      tail = tail.slice(nl + 1);
      if (line.trim() === "") continue;
      const message = { ...JSON.parse(line), at: Date.now() };
      messages.push(message);
      for (const hook of [...hooks]) hook(message);
    }
    return true;
  };
  const { experimental_providerBridge: bridge } = await import(`${new URL("./dist/host.js", import.meta.url).href}?${tag}`);
  bridge.start({ pluginId: "provider-agy", dataDir: root, tempDir: root });
  const started = intervals.map(({ ms }) => ms);

  const until = async (pred, label, ms = 40_000) => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) {
        for (const m of messages.slice(-12)) say(`  ${JSON.stringify(m).slice(0, 300)}`);
        for (const l of log().slice(-12)) say(`  ${l.slice(0, 240)}`);
        throw new Error(`${tag}: timeout waiting for ${label}`);
      }
      await sleep(10);
    }
  };
  let nextId = 1;
  const send = (method, params) => {
    const id = nextId++;
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  const answer = (id, result) => bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id, result }));
  const replies = (id) => messages.filter((m) => m.id === id && m.method === undefined);
  const deltas = (threadId = T, kind = null) =>
    messages
      .filter((m) => m.method === "thread/delta" && m.params.threadId === threadId)
      .flatMap((m) => m.params.deltas.map((d) => ({ ...d, at: m.at })))
      .filter((d) => kind === null || d.kind === kind);
  const warnings = (start, threadId = T) =>
    deltas(threadId, "provider.warning").filter((d) => String(d.summary).startsWith(start));
  const nudges = (threadId = T) => warnings("Turn idle for", threadId);
  const stops = (threadId = T) => warnings("Turn did not respond", threadId);
  const boundaries = (threadId = T) => deltas(threadId, "turn.boundary").map((d) => d.status);
  const said = (threadId = T) =>
    deltas(threadId, "item.textDelta").filter((d) => d.channel === "agentMessage").map((d) => d.text);
  const accepted = () => deltas(T, "input.accepted").map((d) => d.clientRequestId);
  const log = () => readText(join(root, "acp-wrapper.log")).split("\n");
  const journal = (what) => log().filter((l) => l.includes(`orphan watchdog: ${what}`));
  const transcript = () => readText(transcriptPath).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const calls = (method) => transcript().filter((e) => e.method === method);
  const prompts = () => calls("session/prompt").map((e) => e.params.prompt.map((p) => p.text ?? "").join(""));
  const cancels = () => calls("session/cancel").length;
  /** What was asked, without the script and the instructions in front. */
  const asked = () => prompts().map((p) => p.split("</system_instructions>").at(-1).split("[[orphan")[0].trim());

  const options = { model: "fake-model", permissionMode: "full", permissionScope: "full", approvalReviewer: null, permissionEscalation: null, ...opts.options };
  const pid = (threadId = T) =>
    messages.filter((m) => m.method === "thread/identity" && m.params.threadId === threadId).at(-1)?.params.providerThreadId ?? "conv";
  const startParams = (threadId = T) => ({ threadId, cwd: ws, options, instructionMode: "append" });
  const turnParams = (input, threadId = T) => ({
    threadId,
    providerThreadId: pid(threadId),
    clientRequestId: creq(),
    input: [{ type: "text", text: input, mentions: [] }],
    options,
  });
  const start = async (threadId = T) => {
    const id = send("thread/start", startParams(threadId));
    await until(() => replies(id).length > 0, "thread/start");
  };
  const turn = (input, threadId = T) => {
    const params = turnParams(input, threadId);
    return { id: send("turn/start", params), creq: params.clientRequestId };
  };
  const steer = (input) => {
    const params = turnParams(input);
    return { id: send("turn/steer", { ...params, expectedTurnId: "turn-1" }), creq: params.clientRequestId };
  };
  const resume = () => send("thread/resume", { ...startParams(), providerThreadId: pid() });
  const stop = (threadId = T) => send("thread/stop", { threadId, providerThreadId: pid(threadId), intent: "interrupt", activeTurnId: "turn-1" });
  /** `count` turns of the thread are over. */
  const settled = (count, label = `${count} boundaries`) => until(() => boundaries().length >= count, label);
  /** Run once, inside the bridge's own write of the first matching message. */
  const once = (matches, run) => {
    const hook = (message) => {
      if (!matches(message)) return;
      hooks.splice(hooks.indexOf(hook), 1);
      run(message);
    };
    hooks.push(hook);
  };
  const hasDelta = (pred) => (m) => m.method === "thread/delta" && m.params.deltas.some(pred);
  const onStop = (run) =>
    once(hasDelta((d) => String(d.summary).startsWith("Turn did not respond")), () => setImmediate(run));
  /** Ten thresholds without a warning of ours or a cancel at the agent. */
  const quiet = async (name, ms = idle * 10) => {
    const before = cancels();
    await sleep(ms);
    same(name, { nudges: nudges().length, stops: stops().length, cancels: cancels() - before }, { nudges: 0, stops: 0, cancels: 0 });
  };
  const brainFile = (conversation, label = "a1") => {
    const logs = join(root, "accounts", label, ".gemini", "antigravity-cli", "brain", conversation, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, "transcript.jsonl");
    writeFileSync(file, "{}\n");
    return file;
  };
  const close = async () => {
    for (const threadId of new Set(messages.map((m) => m.params?.threadId).filter(Boolean))) stop(threadId);
    await sleep(80);
    process.stdout.write = write;
  };
  return {
    root, bridge, messages, clock, intervals, started, until, send, answer, replies, deltas, nudges, stops, boundaries, said, accepted, log,
    journal, transcript, calls, prompts, asked, cancels, start, turn, steer, resume, stop, settled, once, hasDelta, onStop, quiet, brainFile, close, warnings, startParams,
    setControl: (value) => writeFileSync(controlPath, JSON.stringify(value)),
    release: () => writeFileSync(releasePath, ""),
    agents: () => transcript().filter((e) => e.__orphanPid !== undefined).map((e) => e.__orphanPid),
  };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const fresh = (file) => utimesSync(file, new Date(), new Date(Date.now() + 3_600_000));
const stale = (file) => utimesSync(file, new Date(0), new Date(0));
const isBoundary = (d) => d.kind === "turn.boundary";

// ---------------------------------------------------------------------------
// A. The reminder
// ---------------------------------------------------------------------------

const answersNudge = script({ steps: HUNG, nudges: [{ steps: [text("killed it")], end: true }] });

scenario("A1", async () => {
  const h = await openBridge("A1", { grace: PATIENT });
  await h.start();
  h.turn(answersNudge);
  await h.settled(1);
  same("A1/one-warning", h.nudges().map((d) => [/^Turn idle for \S+ with unfinished background command\(s\) — reminding the agent\.$/u.test(d.summary), d.details, d.vouchedTurn]), [[true, "Command ids: cmd-1", true]]);
  const wire = h.transcript().filter((e) => e.method === "session/prompt" || e.method === "session/cancel").map((e) => e.method);
  same("A1/cancel-then-prompt", wire, ["session/prompt", "session/cancel", "session/prompt"]);
  same("A1/exact-text", h.prompts()[1], NUDGE("cmd-1"));
  same("A1/one-turn", [h.deltas(T, "turn.open").length, h.boundaries()], [1, ["completed"]]);
  check("A1/answer-shown", h.said().includes("killed it"), h.said());
  same("A1/journal", [h.journal("nudge").length, h.journal("recovered").length, h.journal("stop").length], [1, 1, 0]);
  check("A1/journal-line", /orphan watchdog: nudge thread=thr_demo idleMs=\d+ commands=1$/u.test(h.journal("nudge")[0]), h.journal("nudge"));
  await h.close();
});

scenario("A2-plain", async () => {
  const h = await openBridge("A2-plain", { grace: PATIENT });
  await h.start();
  const first = h.turn(answersNudge);
  await h.settled(1);
  const second = h.turn("ordinary");
  await h.settled(2);
  same("A2/only-the-user's", h.accepted(), [first.creq, second.creq]);
  await h.close();
});

scenario("A2-after-stop", async () => {
  const h = await openBridge("A2-after-stop");
  await h.start();
  const first = h.turn(deaf);
  await h.settled(1);
  const second = h.turn("ordinary");
  await h.settled(2);
  same("A2/after-stop", h.accepted(), [first.creq, second.creq]);
  await h.close();
});

scenario("A2-queue-dropped", async () => {
  // The cancelled prompt fails: the bridge drops its queue, reminder included.
  const h = await openBridge("A2-queue-dropped", { grace: PATIENT });
  await h.start();
  const first = h.turn(script({ steps: HUNG, cancelError: { code: -32000, message: "synthetic uncategorized failure" } }));
  await h.settled(1);
  const second = h.turn("ordinary");
  await h.settled(2);
  same("A2/queue-dropped", [h.nudges().length, h.accepted()], [1, [first.creq, second.creq]]);
  await h.close();
});

scenario("A3", async () => {
  const h = await openBridge("A3", { grace: PATIENT });
  await h.start();
  h.turn(script({ steps: HUNG, nudges: [{ steps: [text("still waiting")] }, { steps: [text("done now")], end: true }] }));
  await h.settled(1);
  same("A3/second-reminder", h.nudges().map((d) => d.details), ["Command ids: cmd-1", "Command ids: cmd-1"]);
  same("A3/no-stop", [h.stops().length, h.boundaries(), h.agents().every((p) => p === h.agents()[0])], [0, ["completed"], true]);
  same("A3/recovered-each-time", h.journal("recovered").length, 2);
  const gap = h.nudges()[1].at - h.nudges()[0].at;
  check("A3/after-another-idle", gap >= IDLE - 5, gap);
  await h.close();
});

scenario("A4", async () => {
  const h = await openBridge("A4", { idle: 600 });
  await h.start();
  const output = { everyMs: 50, times: 120, u: { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "in_progress", rawOutput: { stdout: "tick" } } };
  h.turn(script({ steps: [command("cmd-1"), output, done("cmd-1")], end: true }));
  await h.settled(1);
  check("A4/snapshots-seen", h.deltas(T, "command.outputSnapshot").length >= 100, h.deltas(T, "command.outputSnapshot").length);
  same("A4/hands-off", [h.nudges().length, h.stops().length, h.cancels(), h.boundaries()], [0, 0, 0, ["completed"]]);
  await h.close();
});

scenario("A5", async () => {
  const h = await openBridge("A5", { grace: PATIENT, labels: ["a1", "a2"] });
  await h.start();
  h.turn(script({ steps: HUNG, nudges: [{ error: QUOTA }] }));
  await h.settled(1);
  const handoff = h.calls("session/prompt").filter((e) => e.home === "a2").map((e) => e.params.prompt.map((p) => p.text).join(""));
  same("A5/one-handoff", [h.nudges().length, handoff.length, h.boundaries()], [1, 1, ["completed"]]);
  check("A5/carries-the-task", handoff[0]?.includes("do the task") && !handoff[0].includes("provider-agy:watchdog"), handoff);
  await h.close();
});

scenario("A6a", async () => {
  const h = await openBridge("A6a");
  await h.start();
  h.turn(script({ steps: [command("cmd-1"), done("cmd-1"), text("thinking it over")] }));
  await h.until(() => h.said().includes("thinking it over"), "the text");
  const close = h.deltas(T, "item.close").find((d) => d.key.providerItemId === "cmd-1");
  same("A6a/closed-as-command", [close?.item.type, close?.status], ["command", "completed"]);
  await h.quiet("A6a/hands-off");
  same("A6a/turn-open", h.boundaries(), []);
  await h.close();
});

scenario("A6b", async () => {
  const h = await openBridge("A6b", { grace: PATIENT });
  await h.start();
  h.turn(script({
    steps: [command("cmd-1"), tool("sch-1", "schedule"), done("sch-1", { kind: "execute", rawInput: { command: "schedule 60" } })],
    nudges: [{ end: true, steps: [text("ok")] }],
  }));
  await h.settled(1);
  const types = ["item.open", "item.close"].map((kind) => h.deltas(T, kind).find((d) => d.key.providerItemId === "sch-1")?.item.type);
  same("A6b/type-changed", types, ["tool", "command"]);
  same("A6b/reminded-of-the-command", h.nudges().map((d) => d.details), ["Command ids: cmd-1"]);
  await h.close();
});

scenario("A7", async () => {
  // By the second reminder the command is closed on the wire, so nothing but
  // the reminder itself can push the held-back text out.
  const h = await openBridge("A7", { grace: PATIENT });
  await h.start();
  const TAIL = "⚠ Individual quota";
  h.turn(script({
    steps: HUNG,
    nudges: [
      { steps: [thought("looking"), text(TAIL)] },
      { steps: [thought("again"), text("All clear.")], end: true },
    ],
  }));
  await h.settled(1);
  const order = h.deltas().filter((d) => d.kind === "item.textDelta" || d.kind === "provider.warning").map((d) => d.text ?? "WARN");
  same("A7/tail-before-the-reminder", order, ["working on it", "WARN", "looking", "WARN", TAIL, "again", "All clear."]);
  await h.close();
});

// ---------------------------------------------------------------------------
// B. The stop
// ---------------------------------------------------------------------------

scenario("B1-B2", async () => {
  const h = await openBridge("B1-B2");
  await h.start();
  h.turn(deaf);
  await h.settled(1);
  same("B1/two-warnings", [h.nudges().length, h.stops().map((d) => [d.summary, d.details, d.vouchedTurn])], [1, [["Turn did not respond — stopping it to release the thread.", "Command ids: cmd-1. The conversation continues with the next message.", true]]]);
  const waited = h.stops()[0].at - h.nudges()[0].at;
  check("B1/after-the-grace", waited >= GRACE - 5, waited);
  const [agent] = h.agents();
  await h.until(() => !alive(agent), "the agent's exit");
  await h.until(() => h.journal("stop").length > 0, "the stop to finish");
  same("B1/one-interrupted-boundary", h.boundaries(), ["interrupted"]);
  same("B1/journal", h.journal("stop").map((l) => l.split("watchdog: ")[1]), ["stop thread=thr_demo replay=0"]);
  const next = h.turn("next message");
  await h.settled(2);
  same("B2/same-conversation", h.calls("session/load").map((e) => e.params.sessionId), [h.calls("session/prompt")[0].params.sessionId]);
  same("B2/completed", [h.boundaries(), h.replies(next.id).length, h.replies(next.id)[0]?.error], [["interrupted", "completed"], 1, undefined]);
  await h.close();
});

scenario("B3", async () => {
  const h = await openBridge("B3");
  await h.start();
  let next = null;
  h.once(h.hasDelta(isBoundary), () => { next = h.turn("sent at once"); });
  h.turn(deaf);
  await h.settled(2);
  await sleep(300);
  same("B3/completed", h.boundaries(), ["interrupted", "completed"]);
  same("B3/one-clean-answer", h.replies(next.id).map((m) => m.error ?? "ok"), ["ok"]);
  const wire = h.transcript().filter((e) => ["session/load", "session/new", "session/prompt"].includes(e.method)).map((e) => e.method);
  same("B3/new-process-first", wire, ["session/new", "session/prompt", "session/load", "session/prompt"]);
  same("B3/no-errors", h.messages.filter((m) => m.error !== undefined || m.method === "error").length, 0);
  await h.close();
});

/** A deaf agent, reminded, and the user steering before the stop. */
async function steeredDeaf(tag, { before = () => {}, ...opts } = {}) {
  const h = await openBridge(tag, { grace: 600, ...opts });
  await h.start();
  h.turn(deaf);
  await h.until(() => h.said().length > 0, "the first text");
  const queued = before(h);
  await h.until(() => h.nudges().length > 0, "the reminder");
  await sleep(200);
  const steer = h.steer("user steer");
  const steeredAt = Date.now();
  return { h, steer, steeredAt, queued };
}

scenario("B4", async () => {
  const { h, steer, steeredAt } = await steeredDeaf("B4");
  await h.settled(2);
  await sleep(300);
  same("B4/no-recovery", h.journal("recovered").length, 0);
  const waited = h.stops()[0].at - steeredAt;
  check("B4/grace-from-the-steer", waited >= 595, waited);
  same("B4/reached-the-agent-once", h.asked(), ["do the task", "user steer"]);
  same("B4/accepted-once", h.accepted().filter((c) => c === steer.creq).length, 1);
  same("B4/answered-once", h.replies(steer.id).map((m) => m.error ?? "ok"), ["ok"]);
  same("B4/turns", h.boundaries(), ["interrupted", "completed"]);
  await h.close();
});

scenario("B5a-barrier", async () => {
  const h = await openBridge("B5a-barrier");
  await h.start();
  const sent = [];
  h.onStop(() => { sent.push(h.turn("second"), h.turn("third")); });
  h.turn(deaf);
  await h.settled(3);
  same("B5a/in-order", h.asked(), ["do the task", "second", "third"]);
  same("B5a/one-load", h.calls("session/load").length, 1);
  same("B5a/one-answer-each", sent.map(({ id }) => h.replies(id).map((m) => m.error ?? "ok")), [["ok"], ["ok"]]);
  same("B5a/turns", h.boundaries(), ["interrupted", "completed", "completed"]);
  await h.close();
});

scenario("B5a-queue", async () => {
  const h = await openBridge("B5a-queue");
  await h.start();
  h.turn(deaf);
  const queued = h.turn("queued before");
  await h.settled(2);
  same("B5a/queued-turn-runs", [h.asked(), h.boundaries()], [["do the task", "queued before"], ["interrupted", "completed"]]);
  same("B5a/queued-turn-answered", h.replies(queued.id).map((m) => m.error ?? "ok"), ["ok"]);
  await h.close();
});

scenario("B5b", async () => {
  const { h, steer, queued } = await steeredDeaf("B5b", { before: (b) => b.turn("queued before") });
  let resumed = 0;
  let last = null;
  h.onStop(() => { resumed = h.resume(); last = h.turn("after resume"); });
  await h.settled(4);
  same("B5b/one-load", h.calls("session/load").length, 1);
  same("B5b/order", h.asked(), ["do the task", "user steer", "queued before", "after resume"]);
  same("B5b/one-answer-each", [steer.id, queued.id, resumed, last.id].map((id) => h.replies(id).map((m) => m.error ?? "ok")), [["ok"], ["ok"], ["ok"], ["ok"]]);
  same("B5b/nothing-stopped", h.messages.filter((m) => m.error !== undefined).length, 0);
  await h.close();
});

scenario("B5v", async () => {
  const { h, steer } = await steeredDeaf("B5v");
  let started = 0;
  h.onStop(() => { started = h.send("thread/start", h.startParams()); });
  await h.settled(2);
  same("B5v/new-conversation", [h.calls("session/new").length, h.calls("session/load").length], [2, 0]);
  same("B5v/steer-once", h.asked(), ["do the task", "user steer"]);
  same("B5v/one-answer-each", [steer.id, started].map((id) => h.replies(id).map((m) => m.error ?? "ok")), [["ok"], ["ok"]]);
  await h.close();
});

for (const [variant, refusal, reason, barrierResume] of [
  ["restore", "generic", "injected session/new failure", false],
  ["resume", "generic", "injected session/new failure", true],
  // This refusal is answered by the wrapper itself, not by the bridge.
  ["parked", "tos", "disabled by Google", true],
]) {
  scenario(`B5g-${variant}`, async () => {
    const { h, steer } = await steeredDeaf(`B5g-${variant}`);
    h.setControl({ loadFailByLabel: { a1: refusal }, startFailByLabel: { a1: refusal } });
    let resumed = null;
    let last = null;
    h.onStop(() => {
      if (barrierResume) resumed = h.resume();
      last = h.turn("not answered yet");
    });
    await h.settled(2);
    await h.until(() => h.replies(last.id).length > 0, "the refusal");
    await sleep(300);
    same(`B5g-${variant}/steer-not-answered-again`, h.replies(steer.id).map((m) => m.error ?? "ok"), ["ok"]);
    const after = h.deltas().slice(h.deltas().findIndex(isBoundary) + 1).filter((d) => ["turn.open", "provider.error", "turn.boundary"].includes(d.kind));
    same(`B5g-${variant}/one-failed-turn`, after.map((d) => d.status ?? d.kind), ["turn.open", "provider.error", "failed"]);
    check(`B5g-${variant}/says-why`, after[1]?.message.includes(reason) && after[1].settlesTurn === false, after[1]);
    const errors = (id) => h.replies(id).map((m) => [m.error?.code, String(m.error?.message).includes(reason)]);
    same(`B5g-${variant}/unanswered-get-the-reason`, errors(last.id), [[-32000, true]]);
    if (barrierResume) same(`B5g-${variant}/resume-refused`, errors(resumed), [[-32000, true]]);
    await h.close();
  });
}

scenario("B6", async () => {
  const { h, steer } = await steeredDeaf("B6");
  let held = null;
  let stopped = 0;
  h.onStop(() => { held = h.turn("too late"); stopped = h.stop(); });
  await h.until(() => stopped !== 0 && h.replies(stopped).length > 0 && h.boundaries().length > 0, "the user's stop");
  await sleep(1_000);
  same("B6/held-refused", h.replies(held.id).map((m) => [m.error?.code, m.error?.message]), [[-32000, "thread stopped"]]);
  same("B6/no-replay", [h.asked(), h.calls("session/load").length], [["do the task"], 0]);
  same("B6/one-boundary", [h.boundaries(), h.replies(steer.id).length], [["interrupted"], 1]);
  await h.close();
});

for (const [id, tail, delay, first] of [
  ["B7", [text(BANNER), usage], 200, []],
  ["B7a", [], 0, [text(BANNER), usage]],
]) {
  scenario(id, async () => {
    const h = await openBridge(id, { grace: 800 });
    await h.start();
    h.turn(script({ steps: HUNG, cancelDelayMs: delay, onCancel: tail, nudges: [{ steps: [...first, { journal: true }] }] }));
    await h.settled(1);
    same(`${id}/no-recovery`, h.journal("recovered").length, 0);
    same(`${id}/reminded-once-then-stopped`, [h.nudges().length, h.stops().length, h.boundaries()], [1, 1, ["interrupted"]]);
    same(`${id}/reminder-delivered`, h.prompts()[1], NUDGE("cmd-1"));
    const waited = h.stops()[0].at - h.nudges()[0].at;
    check(`${id}/grace-from-the-delivery`, waited >= delay + 795, waited);
    check(`${id}/no-banner`, !h.said().join("").includes("stream was interrupted"), h.said());
    check(`${id}/cancel-noise-was-there`, h.deltas(T, "contextWindow").some((d) => d.used === 100));
    await h.close();
  });
}

for (const [id, tail, delay, first, itemId] of [
  ["B7b", [reasoningOpen("th-1"), reasoningClose("th-1")], 200, [], "th-1"],
  ["B7c", [], 0, [reasoningOpen("th-2"), reasoningClose("th-2")], "th-2"],
]) {
  scenario(id, async () => {
    const h = await openBridge(id, { grace: 800 });
    await h.start();
    h.turn(script({ steps: HUNG, cancelDelayMs: delay, onCancel: tail, nudges: [{ steps: [...first, { journal: true }] }] }));
    await h.settled(1);
    check(`${id}/reasoning-opened`, h.deltas(T, "item.open").some((d) => d.key?.providerItemId === itemId && d.item?.type === "reasoning"));
    check(`${id}/reasoning-closed`, h.deltas(T, "item.close").some((d) => d.key?.providerItemId === itemId && d.item?.type === "reasoning"));
    check(`${id}/no-visible-reasoning-text`, !h.deltas(T, "item.textDelta").some((d) => d.channel === "reasoningText" && /\S/.test(d.text)));
    same(`${id}/no-recovery`, h.journal("recovered").length, 0);
    same(`${id}/reminded-once-then-stopped`, [h.nudges().length, h.stops().length, h.boundaries()], [1, 1, ["interrupted"]]);
    same(`${id}/reminder-delivered`, h.prompts()[1], NUDGE("cmd-1"));
    const waited = h.stops()[0].at - h.nudges()[0].at;
    check(`${id}/grace-from-the-delivery`, waited >= delay + 795, waited);
    await h.close();
  });
}

/** Step 2 given up on: the bridge has not answered, its cancel still runs. */
async function givenUp(tag, opts = {}) {
  const h = await openBridge(tag, { timers: { hold: [STOP_TIMEOUT, CANCEL_TIMEOUT, STOPPING_TTL] }, ...opts });
  await h.start();
  h.turn(deaf);
  await h.until(() => h.clock.waiting(STOP_TIMEOUT) > 0 && h.clock.waiting(CANCEL_TIMEOUT) > 0, "the stop to hang");
  same(`${tag}/no-boundary-yet`, h.boundaries(), []);
  h.clock.fire(STOP_TIMEOUT);
  same(`${tag}/closed-by-the-wrapper`, h.boundaries(), ["interrupted"]);
  return h;
}
const dropped = (h) => h.journal("dropped a late boundary").length;

for (const [variant, forget] of [["stopping", false], ["forgotten", true]]) {
  scenario(`B8a-${variant}`, async () => {
    const h = await givenUp(`B8a-${variant}`);
    if (forget) h.clock.fire(STOPPING_TTL);
    const [agent] = h.agents();
    h.clock.fire(CANCEL_TIMEOUT);
    await h.until(() => !alive(agent), "the agent's exit");
    await sleep(200);
    same(`B8a-${variant}/one-boundary`, [h.boundaries(), dropped(h)], [["interrupted"], 1]);
    await h.close();
  });
}

scenario("B8b-before-open", async () => {
  const h = await givenUp("B8b-before-open", { control: { sessionLoadDelayMs: 2_000 } });
  h.turn("next message");
  await h.until(() => h.calls("session/load").length > 0, "session/load");
  h.clock.fire(CANCEL_TIMEOUT);
  await h.until(() => dropped(h) > 0, "the late boundary");
  same("B8b/before-the-turn-opened", h.deltas(T, "turn.open").length, 1);
  await h.settled(2);
  await sleep(200);
  same("B8b/own-boundary", h.boundaries(), ["interrupted", "completed"]);
  await h.close();
});

scenario("B8b-during", async () => {
  const h = await givenUp("B8b-during");
  h.turn("next message [[hold]]");
  await h.until(() => h.deltas(T, "turn.open").length === 2 && h.said().some((t) => t.includes("answer to")), "the next turn");
  h.clock.fire(CANCEL_TIMEOUT);
  await h.until(() => dropped(h) > 0, "the late boundary");
  same("B8b/not-interrupted", h.boundaries(), ["interrupted"]);
  h.release();
  await h.settled(2);
  same("B8b/completed-by-itself", h.boundaries(), ["interrupted", "completed"]);
  await h.close();
});

scenario("B8v", async () => {
  const h = await givenUp("B8v");
  h.turn("next message [[hold]]");
  await h.until(() => h.said().some((t) => t.includes("answer to")), "the next turn");
  const [agent] = h.agents();
  h.clock.fire(CANCEL_TIMEOUT);
  await h.until(() => dropped(h) > 0 && !alive(agent), "the late answer");
  await sleep(200);
  h.stop();
  await h.settled(2);
  same("B8v/the-user's-stop-goes-through", h.boundaries(), ["interrupted", "interrupted"]);
  await h.close();
});

scenario("B9", async () => {
  same("B9/result", [false, true].map((stopping) => pure.steerResponseAction("result", stopping)), ["confirm", "confirm"]);
  same("B9/error", [false, true].map((stopping) => pure.steerResponseAction("error", stopping)), ["reject", "suppress"]);
});

// ---------------------------------------------------------------------------
// C. Hands off
// ---------------------------------------------------------------------------

for (const name of ["schedule", "run_workflow"]) {
  scenario(`C1-${name}`, async () => {
    const h = await openBridge(`C1-${name}`, { grace: PATIENT });
    await h.start();
    h.turn(script({
      steps: [command("cmd-1"), tool("t-1", name), { sleep: IDLE * 10 }, done("t-1")],
      nudges: [{ steps: [text("ok")], end: true }],
    }));
    await h.settled(1);
    const order = h.deltas().filter((d) => d.kind === "provider.warning" || (d.kind === "item.close" && d.key.providerItemId === "t-1")).map((d) => d.kind);
    same(`C1/${name}-first-then-the-reminder`, order, ["item.close", "provider.warning"]);
    await h.close();
  });
}

scenario("C2", async () => {
  const h = await openBridge("C2", { grace: PATIENT });
  const file = h.brainFile("sub-1");
  fresh(file);
  await h.start();
  h.turn(answersNudge);
  await h.until(() => h.said().length > 0, "the first text");
  await h.quiet("C2/subagent-at-work");
  stale(file);
  await h.settled(1);
  same("C2/then-the-reminder", h.nudges().length, 1);
  await h.close();
});

scenario("C3", async () => {
  const h = await openBridge("C3", { grace: PATIENT, conversations: { "conv-demo2": "a1" } });
  fresh(h.brainFile("conv-demo2"));
  await h.start();
  h.turn(answersNudge);
  await h.settled(1);
  same("C3/neighbour-does-not-count", h.nudges().length, 1);
  await h.close();
});

scenario("C4", async () => {
  const h = await openBridge("C4", {
    grace: PATIENT,
    options: { permissionMode: "accept-edits", permissionScope: "workspace", approvalReviewer: "user", permissionEscalation: "ask" },
  });
  await h.start();
  h.turn(script({ steps: [...HUNG, { ask: true }], nudges: [{ steps: [text("ok")], end: true }] }));
  const asking = () => h.messages.find((m) => m.method === "interaction/request");
  await h.until(() => asking() !== undefined, "the permission request");
  await h.quiet("C4/waiting-for-the-user");
  h.answer(asking().id, { decision: "allow_once" });
  await h.settled(1);
  same("C4/then-the-reminder", h.nudges().length, 1);
  await h.close();
});

scenario("C5-wait", async () => {
  const h = await openBridge("C5-wait");
  await h.start();
  h.turn("history");
  await h.settled(1);
  h.turn(script({ steps: HUNG, error: QUOTA }));
  await h.until(() => h.warnings("Quota resets in").length > 0, "the quota wait");
  await h.quiet("C5/quota-wait");
  same("C5/still-waiting", h.boundaries(), ["completed"]);
  await h.close();
});

scenario("C5-rotation", async () => {
  const h = await openBridge("C5-rotation", { labels: ["a1", "a2"], control: { startDelayMsByLabel: { a2: IDLE * 10 } } });
  await h.start();
  h.turn(script({ steps: HUNG, error: QUOTA }));
  await h.settled(1);
  // The bridge itself cancels the replaced session, so cancels do not count.
  same("C5/rotation", [h.nudges().length, h.stops().length, h.journal("").length, h.boundaries()], [0, 0, 0, ["completed"]]);
  check("C5/rotated", h.calls("session/prompt").some((e) => e.home === "a2"));
  await h.close();
});

scenario("C5-compaction", async () => {
  const h = await openBridge("C5-compaction", { control: { compactTurn: { steps: HUNG } } });
  await h.start();
  h.turn("history");
  await h.settled(1);
  const mention = { start: 0, end: 8, resource: { kind: "command", trigger: "/", name: "compact", source: "command", origin: "builtin", label: "/compact", argumentHint: null } };
  h.send("turn/start", { ...h.startParams(), providerThreadId: "conv", clientRequestId: creq(), input: [{ type: "text", text: "/compact", mentions: [mention] }] });
  await h.until(() => h.deltas(T, "item.open").some((d) => d.item.type === "command"), "the compaction");
  check("C5/compacting", h.deltas(T, "item.open").some((d) => d.item.type === "compaction"));
  await h.quiet("C5/compaction");
  await h.close();
});

scenario("C6", async () => {
  const h = await openBridge("C6");
  await h.start();
  h.turn(script({ steps: [text("thinking")] }));
  await h.until(() => h.said().length > 0, "the text");
  await h.quiet("C6/no-commands");
  await h.close();
});

scenario("C7", async () => {
  const h = await openBridge("C7", { idle: 0 });
  same("C7/no-timer", h.started, [1_000]);
  await h.start();
  h.turn(deaf);
  await h.until(() => h.said().length > 0, "the first text");
  await h.quiet("C7/off", IDLE * 10);
  await h.close();
});

for (const [n, idle, grace] of [[1, "abc", "0"], [2, "-5", "0"]]) {
  scenario(`C8-${n}`, async () => {
    const env = { AGY_ORPHAN_COMMAND_IDLE_MS: idle, AGY_ORPHAN_COMMAND_GRACE_MS: grace };
    same(`C8/defaults-for-${idle}`, pure.readOrphanThresholds(env), { idleMs: 3_600_000, graceMs: 180_000 });
    const h = await openBridge(`C8-${n}`, { idle, grace });
    same(`C8/period-for-${idle}`, h.started, [1_000, 60_000]);
    await h.close();
  });
}
scenario("C8-values", async () => {
  const read = (idle, grace) => Object.values(pure.readOrphanThresholds({ AGY_ORPHAN_COMMAND_IDLE_MS: idle, AGY_ORPHAN_COMMAND_GRACE_MS: grace }));
  same("C8/parsing", [read(undefined, undefined), read("", "1.5"), read("0", "1"), read("150", "100")], [[3_600_000, 180_000], [3_600_000, 180_000], [0, 1], [150, 100]]);
  same("C8/period", [[150, 100], [30, 30], [3_600_000, 180_000]].map(([idleMs, graceMs]) => pure.orphanCheckPeriodMs({ idleMs, graceMs })), [33, 20, 60_000]);
  same("C8/id-list", [pure.listCommandIds(["cmd-1"]), pure.listCommandIds(["1", "2", "3", "4", "5", "6", "7"])], ["cmd-1", "1, 2, 3, 4, 5, +2 more"]);
});

scenario("C9", async () => {
  if (process.getuid?.() === 0) {
    check("C9/skipped-for-root", true);
    return;
  }
  const h = await openBridge("C9", { grace: PATIENT });
  const brain = join(h.brainFile("sub-1"), "..", "..", "..", "..");
  chmodSync(brain, 0);
  await h.start();
  h.turn(answersNudge);
  await h.until(() => h.said().length > 0, "the first text");
  await h.quiet("C9/unreadable-brain");
  const lines = h.journal("cannot read brain");
  check("C9/one-line", lines.length === 1 && lines[0].includes("EACCES"), lines);
  chmodSync(brain, 0o755);
  stale(join(brain, "sub-1", ".system_generated", "logs", "transcript.jsonl"));
  await h.settled(1);
  same("C9/then-the-reminder", h.nudges().length, 1);
  await h.close();
});

scenario("C10", async () => {
  // The SDK's own onClose exits the process; without that the process must
  // still run dry by itself.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, NODE_NO_WARNINGS: "1", PLUG632_SCENARIO: "C10-child" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let out = "";
  child.stderr.on("data", (chunk) => { out += chunk; });
  const code = await new Promise((resolve) => {
    const timer = realSetTimeout(() => child.kill("SIGKILL"), 40_000);
    child.on("close", (exit) => { realClearTimeout(timer); resolve(exit); });
  });
  check("C10/timer-cleared", out.includes("#CLEARED true"), out.slice(-400));
  same("C10/exits-by-itself", code, 0);
});

async function onCloseChild() {
  const h = await openBridge("C10-child");
  const watchdog = h.intervals.find(({ ms }) => ms === pure.orphanCheckPeriodMs({ idleMs: IDLE, graceMs: GRACE }));
  process.exit = () => {};
  h.bridge.onClose();
  say(`#CLEARED ${watchdog?.handle._destroyed === true}`);
}

// ---------------------------------------------------------------------------
// D. The guide
// ---------------------------------------------------------------------------

const GUIDE = `Background commands (run_command / manage_task):
- run_command leaves stdin open. Never pass an unchecked $(...) to tail, cat or grep: if it expands to nothing, the command waits on stdin forever. Check that it is non-empty or add < /dev/null.
- For every non-daemon command (IsDaemon: false) that may outlive WaitMsBeforeAsync, set NotificationTimeoutSeconds.
- Before you end a turn, and before you wait for a timer or for the user, if any command went to the background, run manage_task with Action "list" and "kill" the non-daemon tasks you no longer need.
- An unfinished background task keeps the turn open: the thread stays busy and queued messages are not delivered.`;

scenario("D", async () => {
  let configure = null;
  const contributed = [];
  const nothing = () => {};
  const { default: plugin } = await import(new URL("./dist/server.js", import.meta.url).href);
  await plugin({
    agents: { configure: (fn) => { configure = fn; }, contributeInstructions: (fn) => contributed.push(fn) },
    settings: { define: nothing },
    providers: { register: nothing },
    log: { warn: nothing, info: nothing, error: nothing, debug: nothing },
    hosts: { experimental_client: () => ({ call: async () => null }) },
    rpc: { register: nothing, experimental_invalidate: nothing },
    events: { on: nothing },
    onDispose: nothing,
    sdk: {},
  });
  const instructions = (id) => ({
    ...configure?.({ provider: { id }, thread: { id: T }, project: { id: "p1" }, origin: { pluginId: null } }),
    contributed: contributed.map((fn) => fn({ threadId: T, projectId: "p1" })),
  });
  same("D1/agy", instructions("agy"), { tools: [], skills: [], instructions: GUIDE, contributed: [] });
  same("D2/others", instructions("other"), { tools: [], skills: [], contributed: [] });
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const worker = process.env.PLUG632_SCENARIO;
if (worker === "C10-child") {
  await onCloseChild();
} else if (worker !== undefined) {
  try {
    await scenarios.find((s) => s.id === worker).run();
  } catch (error) {
    check(`${worker}/completed`, false, String(error?.stack ?? error).slice(0, 600));
  }
  process.stderr.write(`#RESULT ${JSON.stringify(checks)}\n`);
  process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
} else {
  await runAll();
}

async function runAll() {
  if (!existsSync(new URL("./dist/host.js", import.meta.url))) {
    say("harness-plug632: dist/ is missing. Run `bb plugin build .` first.");
    process.exit(1);
  }
  const only = process.env.PLUG632_ONLY?.split(",").map((s) => s.trim());
  const queue = scenarios.filter(({ id }) => only === undefined || only.some((o) => id === o || id.startsWith(o)));
  const total = queue.length;
  const jobs = Number(process.env.PLUG632_JOBS) || Math.min(4, Math.max(2, availableParallelism()));
  const startedAt = Date.now();
  const results = [];
  const runNext = async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      const { id } = item;
      const t0 = Date.now();
      const { code, out } = await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
          env: { ...process.env, NODE_NO_WARNINGS: "1", PLUG632_SCENARIO: id },
          stdio: ["ignore", "ignore", "pipe"],
        });
        let text = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => { text += chunk; });
        const timer = setTimeout(() => child.kill("SIGTERM"), 150_000);
        child.on("close", (exit) => { clearTimeout(timer); resolve({ code: exit, out: text }); });
      });
      const line = out.split("\n").find((l) => l.startsWith("#RESULT "));
      const list = line === undefined ? [[`${id}/exited-with-a-result`, false]] : JSON.parse(line.slice(8));
      if (code !== 0 && list.every(([, ok]) => ok)) list.push([`${id}/exit-code`, false]);
      results.push(...list);
      say(`--- ${id} (${((Date.now() - t0) / 1000).toFixed(1)}s)\n${out.split("\n").filter((l) => l !== "" && !l.startsWith("#RESULT")).join("\n")}`);
    }
  };
  await Promise.all(Array.from({ length: jobs }, runNext));
  const failed = results.filter(([, ok]) => !ok);
  say(`\nPLUG-632 harness: ${results.length - failed.length}/${results.length} passed in ${((Date.now() - startedAt) / 1000).toFixed(0)}s (${total} scenarios, ${jobs} at once)`);
  for (const [name] of failed) say(`  - FAILED ${name}`);
  process.exit(failed.length > 0 || results.length === 0 ? 1 : 0);
}
