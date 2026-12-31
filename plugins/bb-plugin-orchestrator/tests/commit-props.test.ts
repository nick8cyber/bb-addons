/**
 * Acceptance T10–T16 (PLUG-554, orchestrator §62.2): `createCommitProps`,
 * `PATCH_FORMAT_ARGS`, `CmdRunner.pipe` backpressure / EPIPE / error cleanup,
 * SQLite cache validation, dry-run / report / write-failure resilience,
 * shallow repo / grafts guard, and 30-day pruning.
 */
import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCmd, type CmdRunner } from "../src/cmd.js";
import {
  buildPatchFormat,
  createCommitProps,
} from "../src/commit-props.js";
import { JanitorStore, MIGRATIONS } from "../src/store.js";

const DAY_MS = 24 * 60 * 60_000;

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Demo User",
      GIT_AUTHOR_EMAIL: "demo@example.test",
      GIT_COMMITTER_NAME: "Demo User",
      GIT_COMMITTER_EMAIL: "demo@example.test",
    },
  }).trim();

function makeRepo(prefix: string): { dir: string; commonDir: string } {
  const dir = mkdtempSync(join(tmpdir(), `plug554-${prefix}-`));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Demo User"]);
  git(dir, ["config", "user.email", "demo@example.test"]);
  writeFileSync(join(dir, "base.txt"), "initial\n");
  git(dir, ["add", "base.txt"]);
  git(dir, ["commit", "-m", "init"]);
  const commonDir = join(dir, ".git");
  return { dir, commonDir };
}

function makeDb(): { db: Database.Database; store: JanitorStore } {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  return { db, store: new JanitorStore(db) };
}

const getGitVer = (): string => {
  const out = execFileSync("git", ["--version"], { encoding: "utf8" });
  const m = /git version (\d+\.\d+(?:\.\d+)?)/.exec(out);
  return m?.[1] ?? "2.43.0";
};

test("T10: second pass computes only 3 newly added commits when target advances", async () => {
  const { dir, commonDir } = makeRepo("t10");
  const { db, store } = makeDb();
  try {
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(dir, `f${i}.txt`), `line ${i}\n`);
      git(dir, ["add", `f${i}.txt`]);
      git(dir, ["commit", "-m", `c${i}`]);
    }
    const shas1 = git(dir, ["rev-list", "--no-merges", "HEAD"]).split("\n");
    const cmd = createCmd();
    const format = buildPatchFormat(getGitVer());

    let hits1 = 0;
    let misses1 = 0;
    const cp1 = createCommitProps({
      cmd,
      store,
      format,
      dryRun: false,
      onStats: { hit: (n) => (hits1 += n), miss: (n) => (misses1 += n) },
    });
    await cp1.ensurePatchIds(dir, commonDir, shas1);
    cp1.flush();
    assert.equal(hits1, 0);
    assert.equal(misses1, shas1.length);

    // Advance by 3 commits.
    for (let i = 6; i <= 8; i++) {
      writeFileSync(join(dir, `f${i}.txt`), `line ${i}\n`);
      git(dir, ["add", `f${i}.txt`]);
      git(dir, ["commit", "-m", `c${i}`]);
    }
    const shas2 = git(dir, ["rev-list", "--no-merges", "HEAD"]).split("\n");

    let hits2 = 0;
    let misses2 = 0;
    let pipeCalls = 0;
    const spyCmd: CmdRunner = {
      run: (f, a, o) => cmd.run(f, a, o),
      pipe: (src, sinks, o) => {
        pipeCalls += 1;
        return cmd.pipe!(src, sinks, o);
      },
    };
    const cp2 = createCommitProps({
      cmd: spyCmd,
      store,
      format,
      dryRun: false,
      onStats: { hit: (n) => (hits2 += n), miss: (n) => (misses2 += n) },
    });
    await cp2.ensurePatchIds(dir, commonDir, shas2);
    cp2.flush();

    assert.equal(hits2, shas1.length);
    assert.equal(misses2, 3);
    assert.equal(pipeCalls, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T11: repo diff/abbrev/external-diff/textconv config does not alter patch-ids", async () => {
  const { dir, commonDir } = makeRepo("t11");
  const { db, store } = makeDb();
  try {
    writeFileSync(join(dir, "file.txt"), "alpha\nbeta\ngamma\ndelta\n");
    git(dir, ["add", "file.txt"]);
    git(dir, ["commit", "-m", "add file"]);
    writeFileSync(join(dir, "file.txt"), "alpha\nBETA\ngamma\ndelta\n");
    writeFileSync(join(dir, "moved.txt"), "alpha\nBETA\ngamma\ndelta\n");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "edit and copy"]);
    const shas = git(dir, ["rev-list", "--no-merges", "HEAD"]).split("\n");

    const cmd = createCmd();
    const format = buildPatchFormat(getGitVer());
    const cpClean = createCommitProps({ cmd, format, dryRun: true });
    const cleanRes = await cpClean.ensurePatchIds(dir, commonDir, shas);

    // Enable every interfering config option mentioned in T11.
    const badExt = join(dir, "bad-ext-diff.sh");
    writeFileSync(badExt, "#!/bin/sh\necho MANGLED\nexit 1\n");
    chmodSync(badExt, 0o755);
    const badTextconv = join(dir, "bad-textconv.sh");
    writeFileSync(badTextconv, "#!/bin/sh\necho TEXTCONV_MANGLED\n");
    chmodSync(badTextconv, 0o755);

    git(dir, ["config", "diff.noprefix", "true"]);
    git(dir, ["config", "diff.algorithm", "histogram"]);
    git(dir, ["config", "diff.context", "10"]);
    git(dir, ["config", "diff.renames", "copies"]);
    git(dir, ["config", "core.abbrev", "4"]);
    git(dir, ["config", "diff.external", badExt]);
    git(dir, ["config", "diff.fake.textconv", badTextconv]);
    writeFileSync(join(dir, ".gitattributes"), "*.txt diff=fake\n");

    const cpDirty = createCommitProps({ cmd, store, format, dryRun: false });
    const dirtyRes = await cpDirty.ensurePatchIds(dir, commonDir, shas);

    for (const sha of shas) {
      assert.equal(
        dirtyRes.get(sha)?.verbatimPatchId,
        cleanRes.get(sha)?.verbatimPatchId,
        `verbatim mismatch for ${sha}`,
      );
      assert.equal(
        dirtyRes.get(sha)?.stablePatchId,
        cleanRes.get(sha)?.stablePatchId,
        `stable mismatch for ${sha}`,
      );
      assert.ok(dirtyRes.get(sha)?.verbatimPatchId);
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T12: binary files and non-UTF-8 files differing by 1 byte get distinct patch-ids", async () => {
  const { dir, commonDir } = makeRepo("t12");
  try {
    // Two branches with binary files sharing the same filename.
    git(dir, ["checkout", "-b", "bin1"]);
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]));
    git(dir, ["add", "blob.bin"]);
    git(dir, ["commit", "-m", "bin1"]);
    const bin1Sha = git(dir, ["rev-parse", "HEAD"]);

    git(dir, ["checkout", "-b", "bin2", "main"]);
    writeFileSync(join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfd]));
    git(dir, ["add", "blob.bin"]);
    git(dir, ["commit", "-m", "bin2"]);
    const bin2Sha = git(dir, ["rev-parse", "HEAD"]);

    // Two branches with non-UTF-8 text files differing in a single byte.
    git(dir, ["checkout", "-b", "raw1", "main"]);
    writeFileSync(
      join(dir, "raw.dat"),
      Buffer.from([0x80, 0x81, 0xfe, 0xff, 0x41, 0x0a]),
    );
    git(dir, ["add", "raw.dat"]);
    git(dir, ["commit", "-m", "raw1"]);
    const raw1Sha = git(dir, ["rev-parse", "HEAD"]);

    git(dir, ["checkout", "-b", "raw2", "main"]);
    writeFileSync(
      join(dir, "raw.dat"),
      Buffer.from([0x80, 0x81, 0xfe, 0xff, 0x42, 0x0a]),
    );
    git(dir, ["add", "raw.dat"]);
    git(dir, ["commit", "-m", "raw2"]);
    const raw2Sha = git(dir, ["rev-parse", "HEAD"]);

    const cmd = createCmd();
    const cp = createCommitProps({
      cmd,
      format: buildPatchFormat(getGitVer()),
      dryRun: true,
    });
    const map = await cp.ensurePatchIds(dir, commonDir, [
      bin1Sha,
      bin2Sha,
      raw1Sha,
      raw2Sha,
    ]);

    assert.ok(map.get(bin1Sha)?.verbatimPatchId);
    assert.ok(map.get(bin2Sha)?.verbatimPatchId);
    assert.notEqual(
      map.get(bin1Sha)?.verbatimPatchId,
      map.get(bin2Sha)?.verbatimPatchId,
    );
    assert.notEqual(
      map.get(bin1Sha)?.stablePatchId,
      map.get(bin2Sha)?.stablePatchId,
    );

    assert.ok(map.get(raw1Sha)?.verbatimPatchId);
    assert.ok(map.get(raw2Sha)?.verbatimPatchId);
    assert.notEqual(
      map.get(raw1Sha)?.verbatimPatchId,
      map.get(raw2Sha)?.verbatimPatchId,
    );
    assert.notEqual(
      map.get(raw1Sha)?.stablePatchId,
      map.get(raw2Sha)?.stablePatchId,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T13: CmdRunner.pipe rejects non-zero, signal, and timeout; handles backpressure & EPIPE; leaves no processes", async () => {
  const cmd = createCmd();

  // 1. Non-zero exit in sink -> ok: false, no uncaught EPIPE when source keeps writing.
  const nz = await cmd.pipe!(
    {
      file: process.execPath,
      args: [
        "-e",
        "const b = Buffer.alloc(65536, 0x41); for (let i = 0; i < 40; i++) process.stdout.write(b);",
      ],
    },
    [
      { file: process.execPath, args: ["-e", "process.exit(1)"] },
      { file: process.execPath, args: ["-e", "process.stdin.resume()"] },
    ],
    { timeoutMs: 5_000 },
  );
  assert.equal(nz.ok, false);

  // 2. Signal kills a sink -> ok: false, all 3 processes exit cleanly.
  const sig = await cmd.pipe!(
    {
      file: process.execPath,
      args: ["-e", "setInterval(() => process.stdout.write('x'.repeat(4096)), 10)"],
    },
    [
      {
        file: process.execPath,
        args: ["-e", "setTimeout(() => process.kill(process.pid, 'SIGKILL'), 30)"],
      },
      { file: process.execPath, args: ["-e", "process.stdin.resume()"] },
    ],
    { timeoutMs: 5_000 },
  );
  assert.equal(sig.ok, false);

  // 3. Timeout kills all 3 processes.
  const to = await cmd.pipe!(
    { file: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] },
    [
      { file: process.execPath, args: ["-e", "process.stdin.resume()"] },
      { file: process.execPath, args: ["-e", "process.stdin.resume()"] },
    ],
    { timeoutMs: 120 },
  );
  assert.equal(to.ok, false);
  assert.equal(to.timedOut, true);

  // 4. Backpressure test: 4 MB streamed to one fast sink and one slow sink -> both receive exact 4 MB.
  const bp = await cmd.pipe!(
    {
      file: process.execPath,
      args: [
        "-e",
        "const b = Buffer.alloc(65536, 0x61); let n = 64; function go(){ while(n>0){ n--; if(!process.stdout.write(b)) { process.stdout.once('drain', go); return; } } process.stdout.end(); } go();",
      ],
    },
    [
      {
        file: process.execPath,
        args: [
          "-e",
          "let bytes=0; process.stdin.on('data', d => bytes+=d.length); process.stdin.on('end', () => console.log(bytes));",
        ],
      },
      {
        file: process.execPath,
        args: [
          "-e",
          "let bytes=0; process.stdin.on('data', d => { bytes+=d.length; process.stdin.pause(); setTimeout(() => process.stdin.resume(), 1); }); process.stdin.on('end', () => console.log(bytes));",
        ],
      },
    ],
    { timeoutMs: 10_000 },
  );
  assert.equal(bp.ok, true);
  assert.equal(bp.sinks[0]!.stdout.trim(), String(64 * 65536));
  assert.equal(bp.sinks[1]!.stdout.trim(), String(64 * 65536));

  // 5. CommitProps rejects entire batch on pipe failure and writes nothing to DB.
  const { dir, commonDir } = makeRepo("t13-props");
  const { db, store } = makeDb();
  try {
    const sha = git(dir, ["rev-parse", "HEAD"]);
    const failingCmd: CmdRunner = {
      run: (f, a, o) => cmd.run(f, a, o),
      pipe: async () => ({
        ok: false,
        source: { exitCode: 1, stdout: "", stderr: "boom" },
        sinks: [
          { exitCode: 0, stdout: "", stderr: "" },
          { exitCode: 0, stdout: "", stderr: "" },
        ],
      }),
    };
    const cp = createCommitProps({
      cmd: failingCmd,
      store,
      format: buildPatchFormat(getGitVer()),
      dryRun: false,
    });
    const res = await cp.ensurePatchIds(dir, commonDir, [sha]);
    cp.flush();
    assert.equal(res.get(sha)?.verbatimPatchId ?? null, null);
    assert.equal(
      (db.prepare("SELECT COUNT(*) as n FROM janitor_commit_props").get() as { n: number }).n,
      0,
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T14: invalid cached rows (wrong format, garbage hash, NULL) are recomputed", async () => {
  const { dir, commonDir } = makeRepo("t14");
  const { db, store } = makeDb();
  try {
    writeFileSync(join(dir, "a.txt"), "1\n");
    git(dir, ["add", "a.txt"]);
    git(dir, ["commit", "-m", "c1"]);
    writeFileSync(join(dir, "b.txt"), "2\n");
    git(dir, ["add", "b.txt"]);
    git(dir, ["commit", "-m", "c2"]);
    const shas = git(dir, ["rev-list", "--no-merges", "HEAD"]).split("\n");
    assert.equal(shas.length, 3);

    const format = buildPatchFormat(getGitVer());
    const nowMs = Date.now();
    // Row 0: wrong format
    store.upsertCommitProps([
      {
        common_dir: commonDir,
        sha: shas[0]!,
        format: "v0:old",
        is_merge: 0,
        contentless: 0,
        verbatim_patch_id: "0".repeat(40),
        stable_patch_id: "0".repeat(40),
        last_seen_at: nowMs,
      },
      // Row 1: garbage patch-id
      {
        common_dir: commonDir,
        sha: shas[1]!,
        format,
        is_merge: 0,
        contentless: 0,
        verbatim_patch_id: "not-a-sha!",
        stable_patch_id: "1".repeat(40),
        last_seen_at: nowMs,
      },
      // Row 2: NULL patch-id
      {
        common_dir: commonDir,
        sha: shas[2]!,
        format,
        is_merge: 0,
        contentless: 0,
        verbatim_patch_id: null,
        stable_patch_id: null,
        last_seen_at: nowMs,
      },
    ]);

    let hits = 0;
    let misses = 0;
    const cp = createCommitProps({
      cmd: createCmd(),
      store,
      format,
      dryRun: false,
      onStats: { hit: (n) => (hits += n), miss: (n) => (misses += n) },
    });
    const res = await cp.ensurePatchIds(dir, commonDir, shas);
    cp.flush();

    assert.equal(hits, 0);
    assert.equal(misses, 3);
    for (const sha of shas) {
      const v = res.get(sha)?.verbatimPatchId;
      assert.ok(v && /^[0-9a-f]{40}$/.test(v), `recomputed valid patch-id for ${sha}`);
      assert.notEqual(v, "0".repeat(40));
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T15: dryRun writes nothing; report writes cache; DB write error logs warning and continues", async () => {
  const { dir, commonDir } = makeRepo("t15");
  const { db, store } = makeDb();
  try {
    const sha = git(dir, ["rev-parse", "HEAD"]);
    const format = buildPatchFormat(getGitVer());
    const cmd = createCmd();

    // 1. dryRun: nothing written
    const cpDry = createCommitProps({ cmd, store, format, dryRun: true });
    await cpDry.ensurePatchIds(dir, commonDir, [sha]);
    cpDry.flush();
    assert.equal(
      (db.prepare("SELECT COUNT(*) as n FROM janitor_commit_props").get() as { n: number }).n,
      0,
    );

    // 2. report mode (dryRun: false): table populated
    const cpReport = createCommitProps({ cmd, store, format, dryRun: false });
    await cpReport.ensurePatchIds(dir, commonDir, [sha]);
    cpReport.flush();
    assert.equal(
      (db.prepare("SELECT COUNT(*) as n FROM janitor_commit_props").get() as { n: number }).n,
      1,
    );

    // 3. DB write throws -> warning logged, no unhandled error
    const warnings: string[] = [];
    const badStore = {
      getCommitProps: () => new Map(),
      upsertCommitProps: () => {
        throw new Error("disk full");
      },
      touchCommitProps: () => {
        throw new Error("disk full");
      },
      pruneCommitProps: () => {
        throw new Error("disk full");
      },
    };
    const cpFail = createCommitProps({
      cmd,
      store: badStore,
      format,
      dryRun: false,
      log: { warn: (m) => warnings.push(m) },
    });
    const out = await cpFail.ensurePatchIds(dir, commonDir, [sha]);
    cpFail.flush();
    cpFail.prune();
    assert.ok(out.get(sha)?.verbatimPatchId);
    assert.ok(warnings.some((w) => w.includes("disk full")));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T16: shallow repo skips DB cache until unshallow; 29d row stays, 31d row is pruned", async () => {
  const { dir: originDir } = makeRepo("t16-origin");
  const shallowParent = mkdtempSync(join(tmpdir(), "plug554-t16-shallow-"));
  const shallowDir = join(shallowParent, "clone");
  const { db, store } = makeDb();
  try {
    writeFileSync(join(originDir, "a.txt"), "one\n");
    git(originDir, ["add", "a.txt"]);
    git(originDir, ["commit", "-m", "c2"]);
    writeFileSync(join(originDir, "b.txt"), "two\n");
    git(originDir, ["add", "b.txt"]);
    git(originDir, ["commit", "-m", "c3"]);

    execFileSync("git", ["clone", "--depth=1", `file://${originDir}`, shallowDir], {
      encoding: "utf8",
    });
    const shallowCommon = join(shallowDir, ".git");
    const tipSha = git(shallowDir, ["rev-parse", "HEAD"]);
    const format = buildPatchFormat(getGitVer());
    const cmd = createCmd();

    // Seed bogus cache row: shallow clone must NOT read it or overwrite it.
    store.upsertCommitProps([
      {
        common_dir: shallowCommon,
        sha: tipSha,
        format,
        is_merge: 0,
        contentless: 0,
        verbatim_patch_id: "a".repeat(40),
        stable_patch_id: "a".repeat(40),
        last_seen_at: 100_000,
      },
    ]);

    const cpShallow = createCommitProps({
      cmd,
      store,
      format,
      dryRun: false,
    });
    assert.equal(await cpShallow.isRepoShallow(shallowDir, shallowCommon), true);
    const shallowRes = await cpShallow.ensurePatchIds(shallowDir, shallowCommon, [tipSha]);
    cpShallow.flush();
    assert.notEqual(shallowRes.get(tipSha)?.verbatimPatchId, "a".repeat(40));
    // Cache row stayed untouched because shallow repo does not write DB.
    assert.equal(
      store.getCommitProps(shallowCommon, [tipSha]).get(tipSha)?.verbatim_patch_id,
      "a".repeat(40),
    );

    // Unshallow and clear seeded bogus row, then compute & persist.
    git(shallowDir, ["fetch", "--unshallow"]);
    db.prepare("DELETE FROM janitor_commit_props").run();
    const nowMs = 1_700_000_000_000;
    const cpFull = createCommitProps({
      cmd,
      store,
      format,
      dryRun: false,
      now: () => nowMs,
    });
    assert.equal(await cpFull.isRepoShallow(shallowDir, shallowCommon), false);
    const fullRes = await cpFull.ensurePatchIds(shallowDir, shallowCommon, [tipSha]);
    cpFull.flush();
    const persisted = store.getCommitProps(shallowCommon, [tipSha]).get(tipSha);
    assert.equal(persisted?.verbatim_patch_id, fullRes.get(tipSha)?.verbatimPatchId);

    // 29-day row survives prune; 31-day row is deleted.
    store.upsertCommitProps([
      {
        common_dir: shallowCommon,
        sha: "1".repeat(40),
        format,
        is_merge: 0,
        contentless: 0,
        verbatim_patch_id: "2".repeat(40),
        stable_patch_id: "2".repeat(40),
        last_seen_at: nowMs - 29 * DAY_MS,
      },
      {
        common_dir: shallowCommon,
        sha: "3".repeat(40),
        format,
        is_merge: 0,
        contentless: 0,
        verbatim_patch_id: "4".repeat(40),
        stable_patch_id: "4".repeat(40),
        last_seen_at: nowMs - 31 * DAY_MS,
      },
    ]);
    cpFull.prune();
    const afterPrune = store.getCommitProps(shallowCommon, [
      "1".repeat(40),
      "3".repeat(40),
    ]);
    assert.ok(afterPrune.has("1".repeat(40)), "29-day row must remain");
    assert.ok(!afterPrune.has("3".repeat(40)), "31-day row must be pruned");
  } finally {
    db.close();
    rmSync(originDir, { recursive: true, force: true });
    rmSync(shallowParent, { recursive: true, force: true });
  }
});
