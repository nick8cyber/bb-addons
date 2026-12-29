/**
 * Acceptance harness for PLUG-624:
 *   B1  Orphaned stale ctl-*.ndjson (session + models probe) swept in start() and onClose()
 *   B2  Stale ctl-live.ndjson referenced via AGY_SHIM_CONTROL of a live child (direct + symlink dir) stays intact
 *   B3  In-memory protection only (/proc/<pid>/environ mocked to ""): active session and stoppingSessions (<10s after thread/stop) stay intact while ctl-orphan.ndjson is removed
 *   B4  Fresh ctl-recent.ndjson (<48h) stays intact
 *   B5  Non-file ctl-dir.ndjson (directory, aged >48h) and symlink ctl-link.ndjson stay intact while regular ctl-orphan.ndjson is removed
 *   B6  Fail-closed on unreadable /proc/<pid>/environ (EACCES, EPERM in our session; EIO): 0 ctl-* removed, stale stderr-*.log still removed, skip logged
 *   B7  Fail-closed on /proc scan errors (/proc readdir, /proc/self/stat, /proc/<pid> stat EIO): 0 ctl-* removed, stale stderr-*.log still removed, skip logged
 *   B8  No false abort on dead/foreign-session environ errors (ENOENT, ESRCH, EACCES foreign session): ctl-orphan.ndjson removed
 *   B9  Non-Linux (process.platform = "darwin"): 0 ctl-* removed, stale stderr-*.log still removed
 *   C1, C3, C4, C5, C6  test:harnesses runner, package.json (no `test` key), README checks
 *
 * Strictly offline, synthetic labels only (thr_demo). Never invokes real `agy`.
 * Usage: node harness-plug624.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installTeardown, trackedMkdtemp } from "./harness-teardown.mjs";

const HERE = fileURLToPath(import.meta.url);
const PLUGIN_DIR = fileURLToPath(new URL(".", import.meta.url));
const HOST_URL = new URL("./dist/host.js", import.meta.url);
const FAKE_ACP = fileURLToPath(new URL("./fake-agy-acp.mjs", import.meta.url));

const AGE_49H_SEC = (Date.now() - 49 * 3_600_000) / 1000;

function ageFile(path) {
  utimesSync(path, AGE_49H_SEC, AGE_49H_SEC);
}

function makeOldFile(path, content = "") {
  writeFileSync(path, content);
  ageFile(path);
}

function makeShimDataDir(prefix) {
  const dir = trackedMkdtemp(join(tmpdir(), prefix));
  const shimDir = join(dir, "acp-shim");
  mkdirSync(shimDir, { recursive: true });
  return { dir, shimDir };
}

function errno(code) {
  const err = new Error(`mock ${code}`);
  err.code = code;
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Child entrypoints (--b1-onclose, --b3-memory-only)
// ---------------------------------------------------------------------------

if (process.argv[2] === "--b1-onclose") {
  const dataDir = process.argv[3];
  const shimDir = join(dataDir, "acp-shim");
  const mod = await import(`${HOST_URL.href}?b1-onclose=${Date.now()}`);
  const bridge = mod.experimental_providerBridge;
  bridge.start({ dataDir });
  // Create stale files AFTER start() so only onClose() can sweep them.
  makeOldFile(join(shimDir, "ctl-orphan.ndjson"));
  makeOldFile(join(shimDir, "ctl-models-1-1.ndjson"));
  await bridge.onClose?.();
  process.exit(0);
}

if (process.argv[2] === "--b3-memory-only") {
  const dataDir = process.argv[3];
  const workspace = process.argv[4];
  const fakeBin = process.argv[5];
  const shimDir = join(dataDir, "acp-shim");

  process.env.AGY_PATH = fakeBin;
  process.env.AGY_CLIPROXY = "0";
  process.env.AGY_ACCOUNTS = "0";

  // Mock /proc/<pid>/environ to "" so /proc provides ZERO protection;
  // only in-memory sessions and stoppingSessions can protect the control file.
  const origReadFileSync = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(path, ...rest) {
    if (typeof path === "string" && /^\/proc\/\d+\/environ$/.test(path)) {
      return "";
    }
    return origReadFileSync.call(this, path, ...rest);
  };
  syncBuiltinESMExports();

  const messages = [];
  let buf = "";
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    buf += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {}
    }
    return true;
  };

  const waitForMsg = async (pred, timeoutMs, label) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find(pred);
      if (found) return found;
      await sleep(25);
    }
    throw new Error(`timeout waiting for ${label}`);
  };

  const mod = await import(`${HOST_URL.href}?b3-mem=${Date.now()}`);
  const bridge = mod.experimental_providerBridge;
  bridge.start({ dataDir });

  const send = (obj) => bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", ...obj }));
  send({ id: 1, method: "initialize", params: { protocolVersion: 2 } });
  await waitForMsg((m) => m.id === 1, 5000, "initialize");

  send({
    id: 2,
    method: "thread/start",
    params: {
      threadId: "thr_demo",
      cwd: workspace,
      instructionMode: "append",
      options: {
        model: "fake-model",
        permissionMode: "full",
        permissionScope: "full",
        approvalReviewer: null,
        permissionEscalation: null,
      },
    },
  });
  const startReply = await waitForMsg((m) => m.id === 2, 15000, "thread/start");
  if (startReply.error) {
    throw new Error(`thread/start failed: ${JSON.stringify(startReply.error)}`);
  }

  const ctlFiles = readdirSync(shimDir).filter(
    (n) => n.startsWith("ctl-thr_demo-") && n.endsWith(".ndjson"),
  );
  if (ctlFiles.length !== 1) {
    throw new Error(`expected 1 ctl-thr_demo-* file, got ${JSON.stringify(ctlFiles)}`);
  }
  const activeCtlName = ctlFiles[0];
  const activeCtlPath = join(shimDir, activeCtlName);

  // Phase 1: session in `sessions` (active).
  ageFile(activeCtlPath);
  const orphanActive = join(shimDir, "ctl-orphan-active.ndjson");
  makeOldFile(orphanActive);
  bridge.start({ dataDir });

  const activeSurvived = existsSync(activeCtlPath);
  const orphanActiveRemoved = !existsSync(orphanActive);

  // Phase 2: thread/stop moves session into `stoppingSessions` (10s TTL).
  // Orderly shim exit via stdin-eof deletes activeCtlPath (~0.5s). Wait for
  // that unlink, then recreate+age activeCtlPath while stoppingSessions is
  // still alive, and sweep again.
  send({ id: 3, method: "thread/stop", params: { threadId: "thr_demo" } });
  await waitForMsg((m) => m.id === 3, 5000, "thread/stop");

  const unlinkDeadline = Date.now() + 3000;
  while (existsSync(activeCtlPath) && Date.now() < unlinkDeadline) {
    await sleep(50);
  }
  makeOldFile(activeCtlPath);
  const orphanStopping = join(shimDir, "ctl-orphan-stopping.ndjson");
  makeOldFile(orphanStopping);
  bridge.start({ dataDir });

  const stoppingSurvived = existsSync(activeCtlPath);
  const orphanStoppingRemoved = !existsSync(orphanStopping);

  // Restore stdout to print JSON summary back to parent harness.
  process.stdout.write = origStdoutWrite;
  fs.readFileSync = origReadFileSync;
  syncBuiltinESMExports();
  process.stdout.write(
    `${JSON.stringify({
      activeCtlName,
      activeSurvived,
      orphanActiveRemoved,
      stoppingSurvived,
      orphanStoppingRemoved,
    })}\n`,
  );
  await bridge.onClose?.();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Main harness runner
// ---------------------------------------------------------------------------

installTeardown();

let caseSeq = 0;
async function loadFreshBridge(tag) {
  caseSeq += 1;
  const mod = await import(`${HOST_URL.href}?plug624=${tag}-${caseSeq}-${Date.now()}`);
  return mod.experimental_providerBridge;
}

const checks = [];
function check(name, ok, detail = "") {
  checks.push([name, Boolean(ok)]);
  console.log(`${ok ? "pass" : "FAIL"} ${name}${detail ? ` ${detail}` : ""}`);
}

function readLog(dataDir) {
  const p = join(dataDir, "acp-wrapper.log");
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

async function withPatchedFs(patches, fn) {
  const originals = {};
  for (const [key, impl] of Object.entries(patches)) {
    originals[key] = fs[key];
    fs[key] = impl(originals[key]);
  }
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    for (const [key, orig] of Object.entries(originals)) {
      fs[key] = orig;
    }
    syncBuiltinESMExports();
  }
}

async function spawnEnvHolder(controlPath) {
  const child = spawn(
    process.execPath,
    ["-e", 'process.stdout.write("ready\\n"); setInterval(() => {}, 60_000);'],
    {
      env: { ...process.env, AGY_SHIM_CONTROL: controlPath },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("holder ready timeout")), 5000);
    child.stdout.once("data", () => {
      clearTimeout(timer);
      resolve();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`holder exited early: ${code}`));
    });
  });
  return child;
}

async function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

// --- B1: Orphaned stale control files swept in start() and onClose() ---
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b1-start-");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  const probe = join(shimDir, "ctl-models-1-1.ndjson");
  makeOldFile(orphan);
  makeOldFile(probe);

  const bridge = await loadFreshBridge("b1-start");
  bridge.start({ dataDir: dir });
  const logText = readLog(dir);

  check("B1 start(): ctl-orphan.ndjson removed", !existsSync(orphan));
  check("B1 start(): ctl-models-1-1.ndjson removed", !existsSync(probe));
  check(
    "B1 start(): log names removed ctl-orphan.ndjson",
    logText.includes("reaper: removed stale shim control file ctl-orphan.ndjson"),
  );
  check(
    "B1 start(): log names removed ctl-models-1-1.ndjson",
    logText.includes("reaper: removed stale shim control file ctl-models-1-1.ndjson"),
  );
}

{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b1-onclose-");
  const res = spawnSync(process.execPath, [HERE, "--b1-onclose", dir], {
    encoding: "utf8",
    timeout: 15000,
  });
  const logText = readLog(dir);
  check("B1 onClose(): child exited 0", res.status === 0, res.stderr?.trim() ?? "");
  check(
    "B1 onClose(): ctl-orphan.ndjson removed",
    !existsSync(join(shimDir, "ctl-orphan.ndjson")),
  );
  check(
    "B1 onClose(): ctl-models-1-1.ndjson removed",
    !existsSync(join(shimDir, "ctl-models-1-1.ndjson")),
  );
  check(
    "B1 onClose(): log names removed ctl-orphan.ndjson",
    logText.includes("reaper: removed stale shim control file ctl-orphan.ndjson"),
  );
}

// --- B2: Live process AGY_SHIM_CONTROL (direct path + symlink dir) ---
{
  const root = trackedMkdtemp(join(tmpdir(), "agy-plug624-b2-"));
  const dataDir = join(root, "data");
  const shimDir = join(dataDir, "acp-shim");
  mkdirSync(shimDir, { recursive: true });
  const symShimDir = join(root, "sym-shim");
  symlinkSync(shimDir, symShimDir);

  const liveDirect = join(shimDir, "ctl-live.ndjson");
  const liveViaLink = join(shimDir, "ctl-live-link.ndjson");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  makeOldFile(liveDirect);
  makeOldFile(liveViaLink);
  makeOldFile(orphan);

  const holder1 = await spawnEnvHolder(liveDirect);
  const holder2 = await spawnEnvHolder(join(symShimDir, "ctl-live-link.ndjson"));
  try {
    const bridge = await loadFreshBridge("b2");
    bridge.start({ dataDir });
    check("B2 direct live AGY_SHIM_CONTROL preserved", existsSync(liveDirect));
    check("B2 symlinked AGY_SHIM_CONTROL preserved", existsSync(liveViaLink));
    check("B2 unrelated ctl-orphan.ndjson removed", !existsSync(orphan));
  } finally {
    await killChild(holder1);
    await killChild(holder2);
  }
}

// --- B3: In-memory protection only (sessions & stoppingSessions) ---
{
  const root = trackedMkdtemp(join(tmpdir(), "agy-plug624-b3-"));
  const dataDir = join(root, "data");
  const workspace = join(root, "ws");
  mkdirSync(join(dataDir, "acp-shim"), { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const fakeBin = join(root, "fake-agy");
  writeFileSync(
    fakeBin,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP}" "$@"\n`,
  );
  chmodSync(fakeBin, 0o755);

  const res = spawnSync(
    process.execPath,
    [HERE, "--b3-memory-only", dataDir, workspace, fakeBin],
    { encoding: "utf8", timeout: 25000 },
  );
  let parsed = null;
  try {
    const lines = (res.stdout || "").trim().split("\n").filter(Boolean);
    parsed = JSON.parse(lines[lines.length - 1]);
  } catch {}
  check(
    "B3 child completed cleanly",
    res.status === 0 && parsed !== null,
    res.status !== 0 ? `exit=${res.status} stderr=${res.stderr?.trim()}` : "",
  );
  check("B3 active session controlFile preserved (environ mocked empty)", parsed?.activeSurvived === true);
  check("B3 orphan removed during active session sweep", parsed?.orphanActiveRemoved === true);
  check(
    "B3 stoppingSessions controlFile preserved (<10s after thread/stop)",
    parsed?.stoppingSurvived === true,
  );
  check("B3 orphan removed during stoppingSessions sweep", parsed?.orphanStoppingRemoved === true);
}

// --- B4: Fresh ctl-recent.ndjson stays intact ---
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b4-");
  const recent = join(shimDir, "ctl-recent.ndjson");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  writeFileSync(recent, "");
  makeOldFile(orphan);

  const bridge = await loadFreshBridge("b4");
  bridge.start({ dataDir: dir });
  check("B4 fresh ctl-recent.ndjson preserved", existsSync(recent));
  check("B4 old ctl-orphan.ndjson removed", !existsSync(orphan));
}

// --- B5: Non-file ctl-dir.ndjson (directory) and symlink stay intact ---
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b5-");
  const dirEntry = join(shimDir, "ctl-dir.ndjson");
  mkdirSync(dirEntry);
  ageFile(dirEntry);

  const externalTarget = join(dir, "external-target.txt");
  makeOldFile(externalTarget, "keep");
  const linkEntry = join(shimDir, "ctl-link.ndjson");
  symlinkSync(externalTarget, linkEntry);

  const orphan = join(shimDir, "ctl-orphan.ndjson");
  makeOldFile(orphan);

  const bridge = await loadFreshBridge("b5");
  bridge.start({ dataDir: dir });
  check(
    "B5 old directory ctl-dir.ndjson preserved",
    existsSync(dirEntry) && lstatSync(dirEntry).isDirectory(),
  );
  check(
    "B5 symlink ctl-link.ndjson preserved",
    lstatSync(linkEntry).isSymbolicLink() && existsSync(externalTarget),
  );
  check("B5 regular ctl-orphan.ndjson still removed", !existsSync(orphan));
}

// --- B5b: TOCTOU swap to symlink between candidate scan and unlink is blocked ---
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b5-toctou-");
  const swapFile = join(shimDir, "ctl-swap.ndjson");
  const externalTarget = join(dir, "swap-target.txt");
  makeOldFile(swapFile);
  makeOldFile(externalTarget, "keep");

  let swapped = false;
  await withPatchedFs(
    {
      readdirSync: (orig) => function (path, ...rest) {
        if (path === "/proc" && !swapped) {
          swapped = true;
          fs.unlinkSync(swapFile);
          fs.symlinkSync(externalTarget, swapFile);
        }
        return orig.call(this, path, ...rest);
      },
    },
    async () => {
      const bridge = await loadFreshBridge("b5-toctou");
      bridge.start({ dataDir: dir });
    },
  );
  check(
    "B5 TOCTOU: file replaced by symlink before unlink is NOT unlinked",
    swapped && lstatSync(swapFile).isSymbolicLink() && existsSync(externalTarget),
  );
}

// --- B6: Fail-closed on unreadable environ (EACCES, EPERM in our session; EIO) ---
for (const code of ["EACCES", "EPERM", "EIO"]) {
  const { dir, shimDir } = makeShimDataDir(`agy-plug624-b6-${code}-`);
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  const oldStderr = join(shimDir, "stderr-old.log");
  makeOldFile(orphan);
  makeOldFile(oldStderr);

  const fakePid = "999991";
  const myUid = process.getuid();
  await withPatchedFs(
    {
      readdirSync: (orig) => function (path, ...rest) {
        if (path === "/proc") return [fakePid];
        return orig.call(this, path, ...rest);
      },
      statSync: (orig) => function (path, ...rest) {
        if (path === `/proc/${fakePid}`) return { uid: myUid };
        return orig.call(this, path, ...rest);
      },
      readFileSync: (orig) => function (path, ...rest) {
        if (path === "/proc/self/stat") return "100 (node) S 1 77777 77777 0 0 0";
        if (path === `/proc/${fakePid}/stat`) return `${fakePid} (node) S 1 77777 77777 0 0 0`;
        if (path === `/proc/${fakePid}/environ`) throw errno(code);
        return orig.call(this, path, ...rest);
      },
    },
    async () => {
      const bridge = await loadFreshBridge(`b6-${code}`);
      bridge.start({ dataDir: dir });
    },
  );
  const logText = readLog(dir);
  check(`B6 (${code}): ctl-orphan.ndjson preserved (0 deletions)`, existsSync(orphan));
  check(`B6 (${code}): stale stderr-old.log still removed`, !existsSync(oldStderr));
  check(
    `B6 (${code}): skip line written to log`,
    logText.includes("reaper: stale shim control sweep skipped:"),
  );
}

// --- B7: Fail-closed on /proc scan errors ---
// 7a: readdirSync("/proc") throws
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b7-proc-");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  const oldStderr = join(shimDir, "stderr-old.log");
  makeOldFile(orphan);
  makeOldFile(oldStderr);

  await withPatchedFs(
    {
      readdirSync: (orig) => function (path, ...rest) {
        if (path === "/proc") throw errno("EACCES");
        return orig.call(this, path, ...rest);
      },
    },
    async () => {
      const bridge = await loadFreshBridge("b7-proc");
      bridge.start({ dataDir: dir });
    },
  );
  const logText = readLog(dir);
  check("B7 (unreadable /proc): ctl-orphan.ndjson preserved", existsSync(orphan));
  check("B7 (unreadable /proc): stderr-old.log removed", !existsSync(oldStderr));
  check(
    "B7 (unreadable /proc): skip line logged",
    logText.includes("reaper: stale shim control sweep skipped:"),
  );
}

// 7b: /proc/self/stat unreadable
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b7-selfstat-");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  const oldStderr = join(shimDir, "stderr-old.log");
  makeOldFile(orphan);
  makeOldFile(oldStderr);

  await withPatchedFs(
    {
      readFileSync: (orig) => function (path, ...rest) {
        if (path === "/proc/self/stat") throw errno("ENOENT");
        return orig.call(this, path, ...rest);
      },
    },
    async () => {
      const bridge = await loadFreshBridge("b7-selfstat");
      bridge.start({ dataDir: dir });
    },
  );
  const logText = readLog(dir);
  check("B7 (unreadable /proc/self/stat): ctl-orphan.ndjson preserved", existsSync(orphan));
  check("B7 (unreadable /proc/self/stat): stderr-old.log removed", !existsSync(oldStderr));
  check(
    "B7 (unreadable /proc/self/stat): skip line logged",
    logText.includes("reaper: stale shim control sweep skipped:"),
  );
}

// 7c: statSync("/proc/<pid>") gives EIO
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b7-stateio-");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  const oldStderr = join(shimDir, "stderr-old.log");
  makeOldFile(orphan);
  makeOldFile(oldStderr);
  const fakePid = "999992";

  await withPatchedFs(
    {
      readdirSync: (orig) => function (path, ...rest) {
        if (path === "/proc") return [fakePid];
        return orig.call(this, path, ...rest);
      },
      statSync: (orig) => function (path, ...rest) {
        if (path === `/proc/${fakePid}`) throw errno("EIO");
        return orig.call(this, path, ...rest);
      },
    },
    async () => {
      const bridge = await loadFreshBridge("b7-stateio");
      bridge.start({ dataDir: dir });
    },
  );
  const logText = readLog(dir);
  check("B7 (stat /proc/<pid> EIO): ctl-orphan.ndjson preserved", existsSync(orphan));
  check("B7 (stat /proc/<pid> EIO): stderr-old.log removed", !existsSync(oldStderr));
  check(
    "B7 (stat /proc/<pid> EIO): skip line logged",
    logText.includes("reaper: stale shim control sweep skipped:"),
  );
}

// --- B8: Non-ambiguous errors (ENOENT, ESRCH, EACCES foreign session) allow sweep ---
for (const sub of [
  { name: "ENOENT", code: "ENOENT", foreign: false },
  { name: "ESRCH", code: "ESRCH", foreign: false },
  { name: "EACCES-foreign-session", code: "EACCES", foreign: true },
]) {
  const { dir, shimDir } = makeShimDataDir(`agy-plug624-b8-${sub.name}-`);
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  makeOldFile(orphan);
  const fakePid = "999993";
  const myUid = process.getuid();

  await withPatchedFs(
    {
      readdirSync: (orig) => function (path, ...rest) {
        if (path === "/proc") return [fakePid];
        return orig.call(this, path, ...rest);
      },
      statSync: (orig) => function (path, ...rest) {
        if (path === `/proc/${fakePid}`) return { uid: myUid };
        return orig.call(this, path, ...rest);
      },
      readFileSync: (orig) => function (path, ...rest) {
        if (path === "/proc/self/stat") return "100 (node) S 1 77777 77777 0 0 0";
        if (path === `/proc/${fakePid}/stat`) {
          return `${fakePid} (daemon) S 1 88888 88888 0 0 0`;
        }
        if (path === `/proc/${fakePid}/environ`) throw errno(sub.code);
        return orig.call(this, path, ...rest);
      },
    },
    async () => {
      const bridge = await loadFreshBridge(`b8-${sub.name}`);
      bridge.start({ dataDir: dir });
    },
  );
  check(`B8 (${sub.name}): ctl-orphan.ndjson removed`, !existsSync(orphan));
}

// --- B9: Non-Linux (process.platform = "darwin") ---
{
  const { dir, shimDir } = makeShimDataDir("agy-plug624-b9-");
  const orphan = join(shimDir, "ctl-orphan.ndjson");
  const oldStderr = join(shimDir, "stderr-old.log");
  makeOldFile(orphan);
  makeOldFile(oldStderr);

  const origDesc = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    const bridge = await loadFreshBridge("b9");
    bridge.start({ dataDir: dir });
  } finally {
    if (origDesc) Object.defineProperty(process, "platform", origDesc);
  }
  check("B9 (darwin): ctl-orphan.ndjson preserved", existsSync(orphan));
  check("B9 (darwin): stderr-old.log still removed", !existsSync(oldStderr));
}

// --- C1, C3, C4, C5, C6: test:harnesses runner, package.json, README ---
function makeRunnerCopy(prefix, { withDist }) {
  const dir = trackedMkdtemp(join(tmpdir(), prefix));
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(join(PLUGIN_DIR, "package.json"), join(dir, "package.json"));
  copyFileSync(
    join(PLUGIN_DIR, "scripts", "test-harnesses.mjs"),
    join(dir, "scripts", "test-harnesses.mjs"),
  );
  if (withDist) {
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "host.js"), "export {};\n");
  }
  return dir;
}

// C1: Missing dist/host.js
{
  const copyDir = makeRunnerCopy("agy-plug624-c1-", { withDist: false });
  const marker = join(copyDir, "ran.txt");
  writeFileSync(
    join(copyDir, "harness-noop.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
  );
  const res = spawnSync("npm", ["run", "test:harnesses"], {
    cwd: copyDir,
    encoding: "utf8",
    timeout: 15000,
  });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  check("C1 missing dist/host.js: non-zero exit", res.status !== 0);
  check("C1 missing dist/host.js: mentions bb plugin build .", combined.includes("bb plugin build ."));
  check("C1 missing dist/host.js: 0 harnesses executed", !existsSync(marker));
}

// C3: Failure does not stop remaining harnesses; teardown and harness.mjs excluded
{
  const copyDir = makeRunnerCopy("agy-plug624-c3-", { withDist: true });
  const ranPass = join(copyDir, "pass.txt");
  const ranExcluded = join(copyDir, "excluded.txt");
  writeFileSync(join(copyDir, "harness-aaa-fail.mjs"), "process.exit(1);\n");
  writeFileSync(
    join(copyDir, "harness-zzz-pass.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranPass)}, "ok");\n`,
  );
  writeFileSync(
    join(copyDir, "harness-teardown.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranExcluded)}, "teardown"); process.exit(99);\n`,
  );
  writeFileSync(
    join(copyDir, "harness.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ranExcluded)}, "live"); process.exit(99);\n`,
  );
  const res = spawnSync("npm", ["run", "test:harnesses"], {
    cwd: copyDir,
    encoding: "utf8",
    timeout: 15000,
  });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  check("C3 failing harness: non-zero exit", res.status !== 0);
  check("C3 failing harness: subsequent harness still executed", existsSync(ranPass));
  check("C3 failing harness: summary names harness-aaa-fail.mjs", combined.includes("harness-aaa-fail.mjs"));
  check("C3 harness-teardown.mjs and harness.mjs not executed", !existsSync(ranExcluded));
}

// C4: Outer AGY_INSTALLS_TRANSPORT=stream-json still runs installs in both acp and stream-json
{
  const copyDir = makeRunnerCopy("agy-plug624-c4-", { withDist: true });
  const logModes = join(copyDir, "modes.txt");
  writeFileSync(
    join(copyDir, "harness-installs.mjs"),
    `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(logModes)}, (process.env.AGY_INSTALLS_TRANSPORT ?? "<unset>") + "\\n");\n`,
  );
  const res = spawnSync("npm", ["run", "test:harnesses"], {
    cwd: copyDir,
    env: { ...process.env, AGY_INSTALLS_TRANSPORT: "stream-json" },
    encoding: "utf8",
    timeout: 15000,
  });
  const modes = existsSync(logModes)
    ? readFileSync(logModes, "utf8").trim().split("\n")
    : [];
  check("C4 outer AGY_INSTALLS_TRANSPORT=stream-json: exit 0", res.status === 0);
  check(
    "C4 installs ran in both acp and stream-json",
    modes.length === 2 && modes[0] === "acp" && modes[1] === "stream-json",
    `got=${JSON.stringify(modes)}`,
  );
}

// C5: No `test` key in package.json
{
  const res = spawnSync("npm", ["pkg", "get", "scripts.test"], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    timeout: 10000,
  });
  check("C5 package.json has no scripts.test key", res.status === 0 && res.stdout.trim() === "{}", `got=${res.stdout?.trim()}`);
}

// C6: README documents command and harness.mjs exclusion
{
  const readme = readFileSync(join(PLUGIN_DIR, "README.md"), "utf8");
  const idx = readme.indexOf("bb plugin build . && npm run test:harnesses");
  const nearby = idx >= 0 ? readme.slice(idx, idx + 600) : "";
  check("C6 README contains build && test:harnesses command", idx >= 0);
  check(
    "C6 README explains harness.mjs requires live account and is excluded",
    nearby.includes("harness.mjs") && /live/i.test(nearby) && /exclud/i.test(nearby),
  );
}

const passed = checks.filter(([, ok]) => ok).length;
console.log(`\n${passed}/${checks.length} passed`);
process.exit(passed === checks.length ? 0 : 1);
