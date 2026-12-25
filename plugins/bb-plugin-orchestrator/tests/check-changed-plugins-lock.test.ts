/**
 * PLUG-483 (orchestrator-release §2 r11.22, ADR-0064):
 * Тесты межворктруйного замка прогона в `scripts/check-changed-plugins.sh`.
 *
 * Запускают копию `scripts/check-changed-plugins.sh` во временных
 * репозиториях с двумя worktree и подставными плагинами без devDependencies
 * (с готовым каталогом `node_modules`). Окружение каждого запуска очищается
 * от BB_CHECK_NO_LOCK, BB_CHECK_LOCK_HELD и BB_CHECK_LOCK_TIMEOUT_SEC,
 * кроме случаев, где они задаются явно.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const SCRIPT_SRC = join(REPO_ROOT, "scripts", "check-changed-plugins.sh");

const HAS_FLOCK =
  spawnSync("sh", ["-c", "command -v flock >/dev/null 2>&1"]).status === 0;
const SKIP_NO_FLOCK = HAS_FLOCK ? false : "flock binary not available on PATH";

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function cleanCheckEnv(
  overrides: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.BB_CHECK_NO_LOCK;
  delete env.BB_CHECK_LOCK_HELD;
  delete env.BB_CHECK_LOCK_TIMEOUT_SEC;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function runScript(
  worktree: string,
  args: string[] = ["main"],
  envOverrides: Record<string, string | undefined> = {},
  hooks?: { onStdout?: (chunk: string) => void },
): Promise<RunResult> {
  const started = Date.now();
  const scriptPath = join(worktree, "scripts", "check-changed-plugins.sh");
  return new Promise((resolvePromise) => {
    const child = spawn("bash", [scriptPath, ...args], {
      cwd: worktree,
      env: cleanCheckEnv(envOverrides),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      const text = c.toString("utf8");
      stdout += text;
      hooks?.onStdout?.(text);
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.once("close", (code) => {
      resolvePromise({
        code,
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    });
  });
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

interface StubPluginSpec {
  name: string;
  testScript: string;
  /**
   * Body of a stub `tsc` in `node_modules/.bin` plus a `tsconfig.json`, so the
   * scenario also runs `tsc --noEmit` (r11.22 §4: the lock interval covers
   * `npm test` + `tsc`).
   */
  tscBody?: string;
}

interface TempRepoFixture {
  root: string;
  wt1: string;
  wt2: string;
  commonDir: string;
  lockFile: string;
  cleanup: () => void;
}

/**
 * Prepares the plugin's `node_modules` so `deps_ok` is satisfied (no `npm ci`)
 * and installs a stub `tsc` when a `tsc` script body is given. `tsconfig.json`
 * is tracked so the scenario sees `has_tsc=1`.
 */
function installStubDeps(dir: string, tscBody?: string): void {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  if (tscBody === undefined) return;
  const binDir = join(dir, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const tsc = join(binDir, "tsc");
  writeFileSync(tsc, `#!/bin/sh\nexec node -e '${tscBody}'\n`);
  chmodSync(tsc, 0o755);
  writeFileSync(join(dir, "tsconfig.json"), "{}\n");
}

function makeTempRepo(plugins: StubPluginSpec[]): TempRepoFixture {
  const root = mkdtempSync(join(tmpdir(), "chk-lock-"));
  const wt1 = join(root, "wt1");
  const wt2 = join(root, "wt2");
  mkdirSync(wt1, { recursive: true });

  git(wt1, ["init", "-b", "main"]);
  git(wt1, ["config", "user.name", "Test"]);
  git(wt1, ["config", "user.email", "test@example.com"]);

  mkdirSync(join(wt1, "scripts"), { recursive: true });
  copyFileSync(SCRIPT_SRC, join(wt1, "scripts", "check-changed-plugins.sh"));
  chmodSync(join(wt1, "scripts", "check-changed-plugins.sh"), 0o755);

  writeFileSync(join(wt1, ".gitignore"), "node_modules/\n.deps-install.lock\n");

  for (const p of plugins) {
    const dir = join(wt1, "plugins", p.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify(
        {
          name: p.name,
          version: "0.0.1",
          scripts: { test: p.testScript },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(dir, "index.js"), "export const v = 0;\n");
  }

  git(wt1, ["add", "."]);
  git(wt1, ["commit", "-m", "base"]);

  // Branch 1 on wt1: touch all plugins so they are changed vs main.
  git(wt1, ["checkout", "-b", "feat-1"]);
  for (const p of plugins) {
    const dir = join(wt1, "plugins", p.name);
    writeFileSync(join(dir, "index.js"), "export const v = 1;\n");
    installStubDeps(dir, p.tscBody);
  }
  git(wt1, ["add", "."]);
  git(wt1, ["commit", "-m", "feat-1"]);

  // Branch 2 on wt2: worktree sharing the same Git common dir.
  git(wt1, ["worktree", "add", "-b", "feat-2", wt2, "main"]);
  for (const p of plugins) {
    const dir = join(wt2, "plugins", p.name);
    writeFileSync(join(dir, "index.js"), "export const v = 2;\n");
    installStubDeps(dir, p.tscBody);
  }
  git(wt2, ["add", "."]);
  git(wt2, ["commit", "-m", "feat-2"]);

  const commonDir = realpathSync(git(wt1, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  const lockFile = join(commonDir, "check-changed-plugins-run.lock");

  return {
    root,
    wt1,
    wt2,
    commonDir,
    lockFile,
    cleanup: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

const SCRIPT_OVERHEAD_MS = 15_000;
const LOCK_READY_TIMEOUT_MS = 20_000;

/** Holds an external exclusive flock on `lockPath` until `release()` is called. */
async function holdExternalLock(
  lockPath: string,
  readyTimeoutMs = LOCK_READY_TIMEOUT_MS,
): Promise<{ release: () => Promise<void> }> {
  const readyFile = `${lockPath}.ready.${process.pid}.${Date.now()}`;
  const child = spawn(
    "bash",
    [
      "-c",
      `exec 9>>"$1"; flock -x 9; echo ready > "$2"; read -r _ || true`,
      "_",
      lockPath,
      readyFile,
    ],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  const deadline = Date.now() + readyTimeoutMs;
  while (!existsSync(readyFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(existsSync(readyFile), "external flock holder failed to acquire lock");
  try {
    rmSync(readyFile, { force: true });
  } catch {}
  return {
    release: async () => {
      try {
        child.stdin?.end("done\n");
      } catch {}
      await new Promise<void>((res) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          res();
          return;
        }
        const timer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {}
          res();
        }, 2_000);
        child.once("exit", () => {
          clearTimeout(timer);
          res();
        });
      });
    },
  };
}

test(
  "PLUG-483: два параллельных запуска в разных worktree не пересекаются; второй ждёт и захватывает замок",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const logDir = mkdtempSync(join(tmpdir(), "chk-lock-log-"));
    const logFile = join(logDir, "intervals.jsonl");
    const releaseFile = join(logDir, "release-r1");
    const r1StartTimeoutMs = 20_000;
    const r1SafetyMs = 30_000;
    // r1 waits for releaseFile (written once r2 prints "waiting for run lock"), with a safety ceiling.
    // Both r1 and r2 log `test.start` / `test.end` from npm test; the stub tsc
    // then logs `tsc.start` / `tsc.end` after a visible sleep. The full lock
    // interval is [test.start … tsc.end]: it must not overlap between runs.
    const logFns = `const fs=require("fs");const id=process.env.RUN_ID;const log=${JSON.stringify(logFile)};const mark=(ev)=>fs.appendFileSync(log,JSON.stringify({id,ev,t:Date.now()})+"\\n");`;
    const testScript = `node -e '${logFns}mark("test.start");const gate=${JSON.stringify(releaseFile)};const finish=()=>{mark("test.end");process.exit(0);};if(id!=="r1"){setTimeout(finish,50);}else{const dl=Date.now()+${r1SafetyMs};const iv=setInterval(()=>{if(fs.existsSync(gate)||Date.now()>dl){clearInterval(iv);finish();}},20);}'`;
    const tscBody = `${logFns}mark("tsc.start");setTimeout(()=>{mark("tsc.end");process.exit(0);},300);`;
    const fix = makeTempRepo([{ name: "stub-a", testScript, tscBody }]);
    try {
      let p1Done = false;
      const p1 = runScript(fix.wt1, ["main"], { RUN_ID: "r1" }).finally(() => {
        p1Done = true;
      });
      // Wait until r1 has entered npm test (and holds the lock) before launching r2,
      // racing with p1 finishing early so a fast failure does not wait for the deadline.
      const deadline = Date.now() + r1StartTimeoutMs;
      while (!p1Done && Date.now() < deadline) {
        if (
          existsSync(logFile) &&
          readFileSync(logFile, "utf8").includes('"r1"')
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.ok(
        existsSync(logFile) && readFileSync(logFile, "utf8").includes('"r1"'),
        "r1 did not enter npm test before launching r2",
      );
      let r2Buf = "";
      const p2 = runScript(
        fix.wt2,
        ["main"],
        { RUN_ID: "r2" },
        {
          onStdout: (chunk) => {
            r2Buf += chunk;
            if (r2Buf.includes("waiting for run lock") && !existsSync(releaseFile)) {
              writeFileSync(releaseFile, "go");
            }
          },
        },
      );
      const [r1, r2] = await Promise.all([p1, p2]);

      assert.equal(r1.code, 0, `r1 failed: ${r1.stdout}\n${r1.stderr}`);
      assert.equal(r2.code, 0, `r2 failed: ${r2.stdout}\n${r2.stderr}`);
      assert.match(r2.stdout, /waiting for run lock/);
      assert.match(r2.stdout, /run lock acquired after \d+s/);
      assert.doesNotMatch(r1.stderr, /run queue busy/);
      assert.doesNotMatch(r2.stderr, /run queue busy/);
      // The scenario must have actually run tsc in both worktrees, otherwise
      // the lock held across tsc is not exercised at all.
      assert.match(r1.stdout, /npx --no-install tsc --noEmit/);
      assert.match(r2.stdout, /npx --no-install tsc --noEmit/);

      const events = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; ev: string; t: number });
      const at = (id: string, ev: string): number => {
        const e = events.find((x) => x.id === id && x.ev === ev);
        assert.ok(e, `missing ${id}/${ev} marker in ${JSON.stringify(events)}`);
        return e!.t;
      };
      const fullInterval = (id: string): [number, number] => {
        const start = at(id, "test.start");
        const end = at(id, "tsc.end");
        assert.ok(end > start, `${id}: tsc.end must follow test.start`);
        return [start, end];
      };
      for (const id of ["r1", "r2"]) {
        // tsc begins only after npm test ended inside the same run.
        assert.ok(
          at(id, "tsc.start") >= at(id, "test.end"),
          `${id}: tsc.start must follow test.end`,
        );
      }
      const [r1Start, r1End] = fullInterval("r1");
      const [r2Start, r2End] = fullInterval("r2");
      // Full lock intervals must not overlap at all: releasing the lock between
      // npm test and tsc would let the other run's npm test start inside this
      // interval and fail this assertion.
      assert.ok(
        r1End <= r2Start || r2End <= r1Start,
        `expected non-overlapping [npm test … tsc] intervals: ` +
          `r1=[${r1Start}..${r1End}], r2=[${r2Start}..${r2End}]`,
      );
    } finally {
      fix.cleanup();
      rmSync(logDir, { recursive: true, force: true });
    }
  },
);

test(
  "PLUG-483: BB_CHECK_NO_LOCK=1 — параллельные запуски пересекаются, в stderr предупреждение, строк ожидания нет",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const syncDir = mkdtempSync(join(tmpdir(), "chk-nolock-"));
    const overlapWaitMs = 15_000;
    // Both runs create their own started file and wait up to overlapWaitMs for the other's started file.
    // Overlap is proven iff both see each other running simultaneously!
    const testScript = `node -e 'const fs=require("fs"),p=require("path");const dir=${JSON.stringify(syncDir)};const id=process.env.RUN_ID;const other=id==="r1"?"r2":"r1";fs.writeFileSync(p.join(dir,id+".started"),String(Date.now()));const dl=Date.now()+${overlapWaitMs};const iv=setInterval(()=>{if(fs.existsSync(p.join(dir,other+".started"))){fs.writeFileSync(p.join(dir,id+".saw"),"ok");clearInterval(iv);process.exit(0);}if(Date.now()>dl){clearInterval(iv);process.exit(1);}},25);'`;
    const fix = makeTempRepo([{ name: "stub-a", testScript }]);
    try {
      const [r1, r2] = await Promise.all([
        runScript(fix.wt1, ["main"], { RUN_ID: "r1", BB_CHECK_NO_LOCK: "1" }),
        runScript(fix.wt2, ["main"], { RUN_ID: "r2", BB_CHECK_NO_LOCK: "1" }),
      ]);
      assert.equal(r1.code, 0, `r1 failed: ${r1.stdout}\n${r1.stderr}`);
      assert.equal(r2.code, 0, `r2 failed: ${r2.stdout}\n${r2.stderr}`);
      assert.ok(existsSync(join(syncDir, "r1.saw")));
      assert.ok(existsSync(join(syncDir, "r2.saw")));
      assert.match(r1.stderr, /BB_CHECK_NO_LOCK=1/);
      assert.match(r2.stderr, /BB_CHECK_NO_LOCK=1/);
      assert.doesNotMatch(r1.stdout, /waiting for run lock/);
      assert.doesNotMatch(r2.stdout, /waiting for run lock/);
    } finally {
      fix.cleanup();
      rmSync(syncDir, { recursive: true, force: true });
    }
  },
);

test(
  "PLUG-483: вложенный вызов сценария на том же репозитории не ждёт замка (BB_CHECK_LOCK_HELD совпадает)",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const markerDir = mkdtempSync(join(tmpdir(), "chk-nested-"));
    const nestedOut = join(markerDir, "nested.txt");
    const testScript = `node -e 'const fs=require("fs"),cp=require("child_process");if(process.env.NESTED_RUN==="1"){fs.writeFileSync(${JSON.stringify(nestedOut)},process.env.BB_CHECK_LOCK_HELD||"");process.exit(0);}const r=cp.spawnSync("bash",["../../scripts/check-changed-plugins.sh","main"],{env:{...process.env,NESTED_RUN:"1"},encoding:"utf8"});fs.writeFileSync(${JSON.stringify(nestedOut)}+".out",r.stdout+"\\n---\\n"+r.stderr);process.exit(r.status??1);'`;
    const fix = makeTempRepo([{ name: "stub-a", testScript }]);
    try {
      const res = await runScript(fix.wt1, ["main"], {
        BB_CHECK_LOCK_TIMEOUT_SEC: "2",
      });
      assert.equal(res.code, 0, `failed: ${res.stdout}\n${res.stderr}`);
      assert.equal(readFileSync(nestedOut, "utf8"), fix.lockFile);
      const childLog = readFileSync(`${nestedOut}.out`, "utf8");
      assert.doesNotMatch(childLog, /waiting for run lock/);
      assert.doesNotMatch(childLog, /run lock acquired/);
    } finally {
      fix.cleanup();
      rmSync(markerDir, { recursive: true, force: true });
    }
  },
);

test(
  "PLUG-483: BB_CHECK_LOCK_HELD от другого репозитория не отключает захват своего замка",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const fix1 = makeTempRepo([{ name: "stub-a", testScript: "node -e 'process.exit(0)'" }]);
    const fix2 = makeTempRepo([{ name: "stub-b", testScript: "node -e 'process.exit(0)'" }]);
    try {
      const holder = await holdExternalLock(fix1.lockFile);
      let released = false;
      let outBuf = "";
      try {
        const res = await runScript(
          fix1.wt1,
          ["main"],
          {
            BB_CHECK_LOCK_HELD: fix2.lockFile,
            BB_CHECK_LOCK_TIMEOUT_SEC: "5",
          },
          {
            onStdout: (chunk) => {
              outBuf += chunk;
              if (outBuf.includes("waiting for run lock") && !released) {
                released = true;
                void holder.release();
              }
            },
          },
        );
        assert.equal(res.code, 0, `failed: ${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /waiting for run lock/);
        assert.match(res.stdout, /run lock acquired after \d+s/);
      } finally {
        await holder.release();
      }
    } finally {
      fix1.cleanup();
      fix2.cleanup();
    }
  },
);

test(
  "PLUG-483: замок занят + BB_CHECK_LOCK_TIMEOUT_SEC=1 → FAILED, run lock timeout (1s), stderr run queue busy, exit 1 ≤10s",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const lockTimeoutSec = 1;
    const maxDurationMs = lockTimeoutSec * 1_000 + SCRIPT_OVERHEAD_MS;
    const fix = makeTempRepo([{ name: "stub-a", testScript: "node -e 'process.exit(0)'" }]);
    const holder = await holdExternalLock(fix.lockFile);
    try {
      const res = await runScript(fix.wt1, ["main"], {
        BB_CHECK_LOCK_TIMEOUT_SEC: String(lockTimeoutSec),
      });
      assert.equal(res.code, 1);
      assert.ok(
        res.durationMs <= maxDurationMs,
        `took too long: ${res.durationMs}ms (limit ${maxDurationMs}ms for timeout=${lockTimeoutSec}s)`,
      );
      assert.match(res.stdout, new RegExp(`waiting for run lock.*up to ${lockTimeoutSec}s`));
      assert.match(res.stdout, new RegExp(`stub-a: run lock not acquired in ${lockTimeoutSec}s`));
      assert.match(res.stdout, /stub-a: FAILED/);
      assert.match(res.stderr, new RegExp(`stub-a: run lock timeout \\(${lockTimeoutSec}s\\)`));
      assert.match(
        lastNonEmptyLine(res.stderr),
        /^check-changed-plugins: run queue busy/,
      );
    } finally {
      await holder.release();
      fix.cleanup();
    }
  },
);

test(
  "PLUG-483: два плагина, замок занят + BB_CHECK_LOCK_TIMEOUT_SEC=2 → первый timeout (2s), второй not checked и его npm test не запускался",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const lockTimeoutSec = 2;
    const maxDurationMs = lockTimeoutSec * 1_000 + SCRIPT_OVERHEAD_MS;
    const markerDir = mkdtempSync(join(tmpdir(), "chk-two-"));
    const secondMarker = join(markerDir, "second-ran");
    const fix = makeTempRepo([
      { name: "stub-a", testScript: "node -e 'process.exit(0)'" },
      {
        name: "stub-b",
        testScript: `node -e 'require("fs").writeFileSync(${JSON.stringify(secondMarker)},"ran")'`,
      },
    ]);
    const holder = await holdExternalLock(fix.lockFile);
    try {
      const res = await runScript(fix.wt1, ["main"], {
        BB_CHECK_LOCK_TIMEOUT_SEC: String(lockTimeoutSec),
      });
      assert.equal(res.code, 1);
      assert.ok(
        res.durationMs < maxDurationMs,
        `expected total wait ~${lockTimeoutSec}s + overhead (limit ${maxDurationMs}ms), got ${res.durationMs}ms`,
      );
      assert.equal(
        (res.stdout.match(/waiting for run lock/g) ?? []).length,
        1,
        `expected exactly one lock wait in stdout:\n${res.stdout}`,
      );
      assert.equal(
        (res.stdout.match(/run lock not acquired/g) ?? []).length,
        1,
        `expected exactly one lock timeout line in stdout:\n${res.stdout}`,
      );
      assert.match(
        res.stdout,
        /stub-a: FAILED\r?\n==> stub-b: not checked \(run queue busy\)/,
        `expected direct transition from stub-a failure to stub-b skipped:\n${res.stdout}`,
      );
      assert.equal(
        (res.stderr.match(/run lock timeout/g) ?? []).length,
        1,
        `expected exactly one run lock timeout in stderr:\n${res.stderr}`,
      );
      assert.match(res.stderr, new RegExp(`stub-a: run lock timeout \\(${lockTimeoutSec}s\\)`));
      assert.doesNotMatch(res.stderr, /stub-b: run lock timeout/);
      assert.match(res.stderr, /stub-b: not checked \(run queue busy\)/);
      assert.equal(
        existsSync(secondMarker),
        false,
        "second plugin npm test must not run after budget is exhausted",
      );
      assert.match(
        lastNonEmptyLine(res.stderr),
        /^check-changed-plugins: run queue busy/,
      );
    } finally {
      await holder.release();
      fix.cleanup();
      rmSync(markerDir, { recursive: true, force: true });
    }
  },
);

test(
  "PLUG-483: BB_CHECK_LOCK_TIMEOUT_SEC=0 при занятом замке — без строки waiting for run lock, сразу run lock not acquired",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const fix = makeTempRepo([{ name: "stub-a", testScript: "node -e 'process.exit(0)'" }]);
    const holder = await holdExternalLock(fix.lockFile);
    try {
      const res = await runScript(fix.wt1, ["main"], {
        BB_CHECK_LOCK_TIMEOUT_SEC: "0",
      });
      assert.equal(res.code, 1);
      assert.doesNotMatch(res.stdout, /waiting for run lock/);
      assert.match(res.stdout, /stub-a: run lock not acquired in 0s/);
      assert.match(res.stderr, /stub-a: run lock timeout \(0s\)/);
      assert.match(
        lastNonEmptyLine(res.stderr),
        /^check-changed-plugins: run queue busy/,
      );
    } finally {
      await holder.release();
      fix.cleanup();
    }
  },
);

test(
  "PLUG-483: свободный замок и зелёные проверки — строки run queue busy нет",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const fix = makeTempRepo([{ name: "stub-a", testScript: "node -e 'process.exit(0)'" }]);
    try {
      const res = await runScript(fix.wt1, ["main"]);
      assert.equal(res.code, 0, `failed: ${res.stdout}\n${res.stderr}`);
      assert.doesNotMatch(res.stdout, /waiting for run lock/);
      assert.doesNotMatch(res.stdout, /run queue busy/);
      assert.doesNotMatch(res.stderr, /run queue busy/);
    } finally {
      fix.cleanup();
    }
  },
);

test("PLUG-483: изменён только scripts/check-changed-plugins.sh — выбирается bb-plugin-orchestrator", async () => {
  const root = mkdtempSync(join(tmpdir(), "chk-script-only-"));
  const marker = join(root, "orch-ran");
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.name", "Test"]);
    git(repo, ["config", "user.email", "test@example.com"]);

    mkdirSync(join(repo, "scripts"), { recursive: true });
    const scriptDst = join(repo, "scripts", "check-changed-plugins.sh");
    copyFileSync(SCRIPT_SRC, scriptDst);
    chmodSync(scriptDst, 0o755);

    const orchDir = join(repo, "plugins", "bb-plugin-orchestrator");
    mkdirSync(orchDir, { recursive: true });
    writeFileSync(
      join(orchDir, "package.json"),
      JSON.stringify(
        {
          name: "bb-plugin-orchestrator",
          version: "0.0.1",
          scripts: {
            test: `node -e 'require("fs").writeFileSync(${JSON.stringify(marker)},"ok")'`,
          },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "base"]);

    mkdirSync(join(orchDir, "node_modules"), { recursive: true });
    git(repo, ["checkout", "-b", "edit-script"]);
    writeFileSync(scriptDst, readFileSync(scriptDst, "utf8") + "\n# touch\n");
    git(repo, ["add", "scripts/check-changed-plugins.sh"]);
    git(repo, ["commit", "-m", "edit script only"]);

    const res = await runScript(repo, ["main"]);
    assert.equal(res.code, 0, `failed: ${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /no plugins affected/);
    assert.match(res.stdout, /==> bb-plugin-orchestrator/);
    assert.ok(existsSync(marker), "bb-plugin-orchestrator test did not run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PLUG-483: PATH без flock — предупреждение в stderr и обычный прогон", async () => {
  const fix = makeTempRepo([{ name: "stub-a", testScript: "node -e 'process.exit(0)'" }]);
  const fakeBin = mkdtempSync(join(tmpdir(), "chk-noflock-bin-"));
  try {
    // Mirror every executable on PATH except `flock` into fakeBin.
    const seen = new Set<string>();
    for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (name === "flock" || seen.has(name)) continue;
        seen.add(name);
        try {
          symlinkSync(join(dir, name), join(fakeBin, name));
        } catch {}
      }
    }

    const res = await runScript(fix.wt1, ["main"], { PATH: fakeBin });
    assert.equal(res.code, 0, `failed: ${res.stdout}\n${res.stderr}`);
    assert.match(
      res.stderr,
      /flock not found — running checks without the cross-checkout lock/,
    );
    assert.match(res.stdout, /stub-a: OK/);
  } finally {
    fix.cleanup();
    rmSync(fakeBin, { recursive: true, force: true });
  }
});

test(
  "PLUG-483: фоновый процесс, оставленный npm test, не держит дескриптор замка",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const pidDir = mkdtempSync(join(tmpdir(), "chk-bg-"));
    const pidFile = join(pidDir, "bg.pid");
    // Spawn a detached background node process that outlives npm test.
    const testScript = `node -e 'const cp=require("child_process"),fs=require("fs");const c=cp.spawn(process.execPath,["-e","setTimeout(()=>{},15000)"],{detached:true,stdio:"ignore"});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));c.unref();process.exit(0);'`;
    const fix = makeTempRepo([{ name: "stub-a", testScript }]);
    let bgPid: number | null = null;
    try {
      const res = await runScript(fix.wt1, ["main"]);
      assert.equal(res.code, 0, `failed: ${res.stdout}\n${res.stderr}`);
      bgPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isFinite(bgPid) && bgPid > 0);
      // Confirm background process is still alive.
      assert.doesNotThrow(() => process.kill(bgPid!, 0));
      // Lock must be immediately acquirable with flock -n!
      const lockCheck = spawnSync("flock", ["-n", fix.lockFile, "true"]);
      assert.equal(
        lockCheck.status,
        0,
        "background child held onto the run lock descriptor",
      );
    } finally {
      if (bgPid) {
        try {
          process.kill(bgPid, "SIGKILL");
        } catch {}
      }
      fix.cleanup();
      rmSync(pidDir, { recursive: true, force: true });
    }
  },
);

test(
  "PLUG-483: некорректные BB_CHECK_LOCK_TIMEOUT_SEC=abc и =7201 — предупреждение и откат к 1800",
  { skip: SKIP_NO_FLOCK },
  async () => {
    const fix = makeTempRepo([{ name: "stub-a", testScript: "node -e 'process.exit(0)'" }]);
    try {
      for (const bad of ["abc", "7201"]) {
        const res = await runScript(fix.wt1, ["main"], {
          BB_CHECK_LOCK_TIMEOUT_SEC: bad,
        });
        assert.equal(res.code, 0, `bad=${bad} failed: ${res.stdout}\n${res.stderr}`);
        assert.match(
          res.stderr,
          new RegExp(`invalid BB_CHECK_LOCK_TIMEOUT_SEC='${bad}' — using 1800`),
        );
      }
    } finally {
      fix.cleanup();
    }
  },
);
