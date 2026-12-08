/**
 * Acceptance tests for §37.11 & §37.12 & §37.14 release scan
 * (`scanReleaseRange`, `runGitleaks`, `parseLogPatchSections`).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeTempDir } from "./helpers/temp.js";
import {
  LEAK_GHP_SECRET,
  LEAK_HOME_PATH,
  LEAK_PERSONAL_EMAIL,
  SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
} from "./fixtures/leak-samples.js";
import { createCmd, type CmdRunOptions, type CmdRunner } from "../src/cmd.js";
type CmdResult = Awaited<ReturnType<CmdRunner["run"]>>;
import { OrchestratorError } from "../src/errors.js";
import {
  SCAN_GIT_CONFIG,
  SCAN_LOG_FLAGS,
  parseLogPatchSections,
  parseRawCommitObject,
  parseRawDiffZ,
  readCommitMetaByShas,
  runGitleaks,
  scanReleaseRange,
  type CommitMeta,
  type ScanFinding,
} from "../src/scan.js";
import { T_RU } from "../src/i18n/index.js";

const RESOLVED_ID = {
  state: "resolved" as const,
  name: "Agent",
  email: "agent@bb.local",
};

const REAL_CMD = createCmd();

function hasGitleaks(): boolean {
  const r = spawnSync("gitleaks", ["version"], { encoding: "utf8" });
  return r.status === 0;
}

function gitVersionTuple(): [number, number] {
  const out = execFileSync("git", ["--version"], { encoding: "utf8" });
  const m = /(\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

function gitAtLeast240(): boolean {
  const [maj, min] = gitVersionTuple();
  return maj > 2 || (maj === 2 && min >= 40);
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...env, GIT_CONFIG_GLOBAL: env.GIT_CONFIG_GLOBAL ?? "/dev/null" },
  }).trim();
}

function initRepo(dir: string, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir], {
    env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  git(dir, ["config", "user.name", "Agent"], env);
  git(dir, ["config", "user.email", "agent@bb.local"], env);
  writeFileSync(join(dir, "base.txt"), "base\n");
  git(dir, ["add", "base.txt"], env);
  git(dir, ["commit", "-q", "-m", "base"], env);
}

function commitFiles(
  repo: string,
  files: Record<string, string | Buffer | null>,
  msg: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(repo, rel);
    if (body === null) {
      rmSync(abs, { force: true });
      git(repo, ["rm", "-q", "-f", "--", rel], env);
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, body);
      git(repo, ["add", "-f", "--", rel], env);
    }
  }
  git(repo, ["commit", "-q", "-m", msg], env);
  return git(repo, ["rev-parse", "HEAD"], env);
}

const BLOCK_LEAKS = {
  machine: "block" as const,
  bbIds: "block" as const,
  trailers: "block" as const,
  allow: [] as string[],
};

function readCommits(repo: string, baseSha: string, headSha: string): CommitMeta[] {
  const shas = git(repo, ["rev-list", `${baseSha}..${headSha}`])
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return shas.map((sha) => {
    const raw = execFileSync("git", ["-C", repo, "cat-file", "commit", sha], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    return parseRawCommitObject(sha, raw, { allowEncodingHeader: true });
  });
}

/** Wraps REAL_CMD while mocking gitleaks (unless passThroughGitleaks=true) and optionally intercepting git/recording calls. */
function makeWrappedCmd(opts?: {
  passThroughGitleaks?: boolean;
  gitleaksJson?: unknown[];
  onRun?: (cmdName: string, args: string[], runOpts?: CmdRunOptions) => CmdResult | null | undefined | Promise<CmdResult | null | undefined>;
}): { cmd: CmdRunner; calls: Array<{ cmdName: string; args: string[]; opts?: CmdRunOptions }> } {
  const calls: Array<{ cmdName: string; args: string[]; opts?: CmdRunOptions }> = [];
  const cmd: CmdRunner = {
    async run(cmdName, args, runOpts) {
      calls.push({ cmdName, args: [...args], opts: runOpts });
      if (opts?.onRun) {
        const over = await opts.onRun(cmdName, args, runOpts);
        if (over) return over;
      }
      if (cmdName === "gitleaks" && !opts?.passThroughGitleaks) {
        const json = JSON.stringify(opts?.gitleaksJson ?? []);
        return {
          exitCode: 0,
          stdout: json,
          stderr: "",
          timedOut: false,
        };
      }
      return REAL_CMD.run(cmdName, args, runOpts);
    },
  };
  return { cmd, calls };
}

function listScanTmpDirs(): string[] {
  try {
    return readdirSync(tmpdir()).filter((n) => n.startsWith("orch-scan-idx-"));
  } catch {
    return [];
  }
}

// ────────────────────────────────────────────────────────────────────────
// §37.11 п.1-2 / §37.14: adversarial attributes (release scan)
// ────────────────────────────────────────────────────────────────────────

test("§37.11 / §37.14 (а)-(е), (з): adversarial .gitattributes, info/attributes, filter=lfs, block severity immune to own/allow", async () => {
  const mkBaseAndRun = async (
    prefix: string,
    setup: (repo: string) => { baseSha: string; headSha: string },
  ): Promise<ScanFinding[]> => {
    const tmp = makeTempDir(prefix);
    const repo = join(tmp, "repo");
    initRepo(repo);
    const { baseSha, headSha } = setup(repo);
    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: { ...BLOCK_LEAKS, allow: ["docs/**"] },
      identity: RESOLVED_ID,
    });
    return res.findings;
  };

  // (а) range commit has .gitattributes * -diff + docs/a.md with secret -> gitattributes-unsafe
  {
    const f = await mkBaseAndRun("orch-sc-attr-a-", (repo) => {
      const baseSha = git(repo, ["rev-parse", "HEAD"]);
      const headSha = commitFiles(
        repo,
        { ".gitattributes": "* -diff\n", "docs/a.md": `token=${LEAK_GHP_SECRET}\n` },
        "hide",
      );
      return { baseSha, headSha };
    });
    assert.ok(f.some((x) => x.category === 1 && x.rule === "gitattributes-unsafe" && x.severity === "block"));
  }

  // (б) .gitattributes * -diff added AND removed inside range -> gitattributes-unsafe
  {
    const f = await mkBaseAndRun("orch-sc-attr-b-", (repo) => {
      const baseSha = git(repo, ["rev-parse", "HEAD"]);
      commitFiles(repo, { ".gitattributes": "* -diff\n" }, "add unsafe");
      const headSha = commitFiles(repo, { ".gitattributes": null, "docs/a.md": "clean\n" }, "remove");
      return { baseSha, headSha };
    });
    assert.ok(f.some((x) => x.rule === "gitattributes-unsafe" && x.severity === "block"));
  }

  // (в) base already has *.md -diff in .gitattributes; range commit adds secret in docs/a.md -> attribute-hides-content
  {
    const f = await mkBaseAndRun("orch-sc-attr-v-", (repo) => {
      commitFiles(repo, { ".gitattributes": "*.md -diff\n" }, "base attr");
      const baseSha = git(repo, ["rev-parse", "HEAD"]);
      const headSha = commitFiles(repo, { "docs/a.md": `token=${LEAK_GHP_SECRET}\n` }, "secret");
      return { baseSha, headSha };
    });
    assert.ok(f.some((x) => x.category === 1 && x.rule === "attribute-hides-content" && x.severity === "block"));
  }

  // (г) local info/attributes * -diff -> attribute-hides-content
  {
    const f = await mkBaseAndRun("orch-sc-attr-g-", (repo) => {
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      writeFileSync(join(repo, ".git", "info", "attributes"), "* -diff\n");
      const baseSha = git(repo, ["rev-parse", "HEAD"]);
      const headSha = commitFiles(repo, { "docs/a.md": "plain text\n" }, "doc");
      return { baseSha, headSha };
    });
    assert.ok(f.some((x) => x.rule === "attribute-hides-content" && x.severity === "block"));
  }

  // (д) [attr] macro in .gitattributes -> gitattributes-unsafe
  {
    const f = await mkBaseAndRun("orch-sc-attr-d-", (repo) => {
      const baseSha = git(repo, ["rev-parse", "HEAD"]);
      const headSha = commitFiles(repo, { ".gitattributes": "[attr]hide -diff\n*.md hide\n" }, "macro");
      return { baseSha, headSha };
    });
    assert.ok(f.some((x) => x.rule === "gitattributes-unsafe" && x.severity === "block"));
  }

  // (е) filter=lfs -> attribute-hides-content
  {
    const f = await mkBaseAndRun("orch-sc-attr-e-", (repo) => {
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      writeFileSync(join(repo, ".git", "info", "attributes"), "*.md filter=lfs\n");
      const baseSha = git(repo, ["rev-parse", "HEAD"]);
      const headSha = commitFiles(repo, { "docs/a.md": "plain\n" }, "lfs");
      return { baseSha, headSha };
    });
    assert.ok(f.some((x) => x.rule === "attribute-hides-content" && x.severity === "block"));
  }
});

test("§37.11 / §37.14 (ж): temp index without --source/--attr-source, matrix vs --source oracle, wt ignored, cleanup, update-index error", async () => {
  const tmp = makeTempDir("orch-sc-idx-");
  const repo = join(tmp, "repo");
  initRepo(repo);

  const customAttr = join(tmp, "core-attr");
  writeFileSync(customAttr, "*.secret -diff\n");
  git(repo, ["config", "core.attributesFile", customAttr]);
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "attributes"), "[attr]hide -diff\n*.macro hide\n");

  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const c1 = commitFiles(
    repo,
    {
      "docs/.gitattributes": "*.sub -diff\n",
      "docs/a.sub": "hidden sub\n",
      "docs/b.secret": "hidden core\n",
      "docs/c.macro": "hidden macro\n",
    },
    "c1",
  );
  // symlink .gitattributes + delete docs/.gitattributes in c2
  symlinkSync("docs/a.sub", join(repo, "sub-link"));
  mkdirSync(join(repo, "sub"), { recursive: true });
  symlinkSync("/etc/passwd", join(repo, "sub/.gitattributes"));
  git(repo, ["add", "sub-link", "sub/.gitattributes"]);
  git(repo, ["rm", "-q", "docs/.gitattributes"]);
  git(repo, ["commit", "-q", "-m", "c2"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);

  // Dirty working-tree .gitattributes MUST NOT affect check-attr on historical commits
  writeFileSync(join(repo, ".gitattributes"), "* diff=wt_should_not_apply\n");

  const beforeTmp = new Set(listScanTmpDirs());
  const { cmd, calls } = makeWrappedCmd({ gitleaksJson: [] });
  const res = await scanReleaseRange(cmd, {
    repoPath: repo,
    baseSha,
    headSha,
    commits: readCommits(repo, baseSha, headSha),
    leaks: BLOCK_LEAKS,
    identity: RESOLVED_ID,
  });

  // Assert no --source or --attr-source in any git call
  for (const c of calls) {
    assert.ok(!c.args.includes("--source"), `forbidden --source in ${c.args.join(" ")}`);
    assert.ok(!c.args.some((a) => a.startsWith("--source=")), `forbidden --source= in ${c.args.join(" ")}`);
    assert.ok(!c.args.includes("--attr-source"), `forbidden --attr-source in ${c.args.join(" ")}`);
    assert.ok(!c.args.some((a) => a.startsWith("--attr-source=")), `forbidden --attr-source= in ${c.args.join(" ")}`);
  }

  // Assert expected hidden attributes and symlink .gitattributes findings
  assert.ok(res.findings.some((x) => x.rule === "attribute-hides-content" && x.file === "docs/a.sub"));
  assert.ok(res.findings.some((x) => x.rule === "attribute-hides-content" && x.file === "docs/b.secret"));
  assert.ok(res.findings.some((x) => x.rule === "attribute-hides-content" && x.file === "docs/c.macro"));
  assert.ok(res.findings.some((x) => x.rule === "gitattributes-unsafe" && x.file === "sub/.gitattributes"));

  // Oracle check against git check-attr --source=<c1> when git >= 2.40
  if (gitAtLeast240()) {
    const oracleOut = execFileSync(
      "git",
      ["-C", repo, "check-attr", "-z", `--source=${c1}`, "--stdin", "diff", "filter"],
      {
        encoding: "utf8",
        input: "docs/a.sub\0docs/b.secret\0docs/c.macro\0",
      },
    );
    assert.match(oracleOut, /docs\/a\.sub\0diff\0unset/);
    assert.match(oracleOut, /docs\/b\.secret\0diff\0unset/);
    assert.match(oracleOut, /docs\/c\.macro\0diff\0unset/);
  }

  // Verify working-tree .gitattributes did NOT cause attribute-hides-content on docs/a.sub in c2?
  // Note: docs/.gitattributes in c1 matches both sub; wait: verify sub-link wasn't flagged as diff=wt_should_not_apply!
  assert.ok(!res.findings.some((x) => x.problem.includes("wt_should_not_apply")));

  // Temp index dir cleaned up
  const afterTmp = listScanTmpDirs().filter((d) => !beforeTmp.has(d));
  assert.deepEqual(afterTmp, []);

  // Cleanup even after failure + update-index error -> scan-failed
  const { cmd: errCmd } = makeWrappedCmd({
    onRun(name, args) {
      if (name === "git" && args.includes("update-index")) {
        return { exitCode: 128, stdout: "", stderr: "update-index exploded", timedOut: false };
      }
      return null;
    },
  });
  await assert.rejects(
    scanReleaseRange(errCmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    }),
    (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
  );
  const afterErrTmp = listScanTmpDirs().filter((d) => !beforeTmp.has(d));
  assert.deepEqual(afterErrTmp, []);

  // §37.11 п.2: a successful check-attr answer missing a requested path
  // (empty, and separately one path dropped) → scan-failed, not a pass.
  for (const variant of ["empty", "partial"] as const) {
    const { cmd: gapCmd } = makeWrappedCmd({
      async onRun(name, args, runOpts) {
        if (name !== "git" || !args.includes("check-attr")) return null;
        if (variant === "empty") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
        const real = await REAL_CMD.run(name, args, runOpts);
        const tok = real.stdout.split("\0");
        const out: string[] = [];
        let dropped = false;
        for (let i = 0; i + 2 < tok.length; i += 3) {
          if (!dropped) {
            dropped = true;
            continue;
          }
          out.push(tok[i]!, tok[i + 1]!, tok[i + 2]!);
        }
        return { ...real, stdout: out.length ? `${out.join("\0")}\0` : "" };
      },
    });
    await assert.rejects(
      scanReleaseRange(gapCmd, {
        repoPath: repo,
        baseSha,
        headSha,
        commits: readCommits(repo, baseSha, headSha),
        leaks: BLOCK_LEAKS,
        identity: RESOLVED_ID,
      }),
      (e: unknown) =>
        e instanceof OrchestratorError &&
        e.code === "scan-failed" &&
        /check-attr answer is missing a requested path/.test(e.message),
      variant,
    );
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.12: git config, gitleaks env, audit diff, Binary stub, replace/grafts
// ────────────────────────────────────────────────────────────────────────

test("§37.12 / §37.14 (а)-(ж): core.bigFileThreshold=1, gitleaks env & integration, Binary files stub, refs/replace & info/grafts", async () => {
  const tmp = makeTempDir("orch-sc-cfg-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["config", "core.bigFileThreshold", "1"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const cMid = commitFiles(repo, { "docs/transient.md": `stripe=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n` }, "transient");
  const headSha = commitFiles(
    repo,
    {
      "docs/transient.md": null,
      "docs/a.md": `ghp=${LEAK_GHP_SECRET}\n`,
    },
    "keep ghp",
  );

  // (а), (б), (в) controlled env to runGitleaks
  let capturedGitleaksEnv: NodeJS.ProcessEnv | undefined;
  const { cmd: mockCmd } = makeWrappedCmd({
    gitleaksJson: [
      { File: "docs/transient.md", StartLine: 1, EndLine: 1, RuleID: "stripe-access-token", Commit: cMid },
    ],
    onRun(cmdName, _args, runOpts) {
      if (cmdName === "gitleaks") capturedGitleaksEnv = runOpts?.env;
      return null;
    },
  });
  const scanRes = await scanReleaseRange(mockCmd, {
    repoPath: repo,
    baseSha,
    headSha,
    commits: readCommits(repo, baseSha, headSha),
    leaks: BLOCK_LEAKS,
    identity: RESOLVED_ID,
  });
  assert.ok(scanRes.findings.some((f) => f.rule === "github-token" && f.file === "docs/a.md"));
  assert.ok(scanRes.findings.some((f) => f.rule === "gitleaks:stripe-access-token"));
  // (г) audit packet diff contains real added lines, NOT Binary files
  assert.match(scanRes.diff, /\+ghp=/);
  assert.doesNotMatch(scanRes.diff, /Binary files/);

  // (в) inspect GIT_CONFIG_COUNT & scrubbed keys in runGitleaks env
  assert.ok(capturedGitleaksEnv);
  assert.equal(capturedGitleaksEnv!.GIT_CONFIG_PARAMETERS, undefined);
  assert.equal(capturedGitleaksEnv!.GIT_EXTERNAL_DIFF, undefined);
  assert.equal(capturedGitleaksEnv!.GIT_ATTR_SOURCE, undefined);
  assert.equal(capturedGitleaksEnv!.GIT_NO_REPLACE_OBJECTS, "1");
  assert.equal(capturedGitleaksEnv!.GIT_CONFIG_COUNT, String(SCAN_GIT_CONFIG.length));

  // Real gitleaks integration under hostile GIT_CONFIG_PARAMETERS & core.bigFileThreshold=1
  if (hasGitleaks()) {
    const prevParams = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = "'core.bigFileThreshold=1'";
    try {
      const realGlFindings = await runGitleaks(REAL_CMD, repo, baseSha, headSha, T_RU, []);
      assert.ok(
        realGlFindings.some((f) => f.rule.includes("stripe") || f.rule.includes("github")),
        `expected real gitleaks findings despite core.bigFileThreshold=1, got ${JSON.stringify(realGlFindings)}`,
      );
    } finally {
      if (prevParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = prevParams;
    }
  }

  // (д) git stub replacing range diff (and separately log -p) with Binary files differ -> patch-hides-content
  for (const mode of ["range-diff", "log-p"] as const) {
    const { cmd: binStub } = makeWrappedCmd({
      gitleaksJson: [],
      onRun(cmdName, args) {
        if (cmdName === "git" && mode === "range-diff" && args.includes("diff") && (args.includes("--unified=0") || args.includes("-U0"))) {
          return {
            exitCode: 0,
            stdout: "diff --git a/docs/a.md b/docs/a.md\nBinary files a/docs/a.md and b/docs/a.md differ\n",
            stderr: "",
            timedOut: false,
          };
        }
        if (cmdName === "git" && mode === "log-p" && args.includes("log") && args.includes("-p")) {
          return {
            exitCode: 0,
            stdout: [
              `commit ${headSha}`,
              "Author: A <a@b.c>",
              "Date: Mon Jan 1 00:00:00 2024 +0000",
              "",
              "    keep ghp",
              "",
              "diff --git a/docs/a.md b/docs/a.md",
              "Binary files a/docs/a.md and b/docs/a.md differ",
              `commit ${cMid}`,
              "Author: A <a@b.c>",
              "Date: Mon Jan 1 00:00:00 2024 +0000",
              "",
              "    transient",
              "",
              "diff --git a/docs/transient.md b/docs/transient.md",
              "new file mode 100644",
              "--- /dev/null",
              "+++ b/docs/transient.md",
              "@@ -0,0 +1 @@",
              `+stripe=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}`,
              "",
            ].join("\n"),
            stderr: "",
            timedOut: false,
          };
        }
        return null;
      },
    });
    const r = await scanReleaseRange(binStub, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(
      r.findings.some((f) => f.rule === "patch-hides-content" && f.category === 1 && f.severity === "block"),
      `${mode}: expected patch-hides-content`,
    );
  }

  // (ж) refs/replace/* ignored by scan
  {
    const cleanBlob = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], {
      encoding: "utf8",
      input: "replaced clean\n",
    }).trim();
    const realBlob = git(repo, ["rev-parse", `${headSha}:docs/a.md`]);
    git(repo, ["replace", realBlob, cleanBlob]);
    const r = await scanReleaseRange(makeWrappedCmd({ gitleaksJson: [] }).cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(r.findings.some((f) => f.rule === "github-token" && f.file === "docs/a.md"));
  }

  // (ж2) info/grafts present -> scan-failed
  {
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "grafts"), `${headSha} ${baseSha}\n`);
    await assert.rejects(
      scanReleaseRange(makeWrappedCmd({ gitleaksJson: [] }).cmd, {
        repoPath: repo,
        baseSha,
        headSha,
        commits: readCommits(repo, baseSha, headSha),
        leaks: BLOCK_LEAKS,
        identity: RESOLVED_ID,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.12 п.1а / §37.14: git log header format & strict parser
// ────────────────────────────────────────────────────────────────────────

test("§37.12 п.1а / §37.14 (а)-(д): log formatting keys overridden cleanly, strict log header & Commit checks", async () => {
  const tmp = makeTempDir("orch-sc-log-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", "side"]);
  commitFiles(repo, { "side.txt": "side\n" }, "side commit");
  git(repo, ["checkout", "-q", "main"]);
  commitFiles(repo, { "main.txt": "main\n" }, "main commit");
  git(repo, ["merge", "-q", "--no-ff", "-m", "merge side", "side"]);

  // Unrelated orphan history merged in (tests log.showRoot=false neutralization!)
  git(repo, ["checkout", "-q", "--orphan", "unrel"]);
  git(repo, ["rm", "-rf", "-q", "."]);
  const rootCommit = commitFiles(repo, { "orphan.txt": "orphan root\n" }, "orphan root");
  git(repo, ["checkout", "-q", "main"]);
  git(repo, ["merge", "-q", "--allow-unrelated-histories", "--no-ff", "-m", "merge orphan", "unrel"]);
  const headSha = git(repo, ["rev-parse", "HEAD"]);

  // Poison BOTH local repo config and global config with adversarial log settings
  const globalCfg = join(tmp, "hostile-global-cfg");
  writeFileSync(
    globalCfg,
    `[log]\n\tabbrevCommit = true\n\tdecorate = full\n\tshowSignature = true\n\tdiffMerges = combined\n\tshowRoot = false\n\tdate = relative\n[format]\n\tpretty = oneline\n`,
  );
  for (const [k, v] of [
    ["log.abbrevCommit", "true"],
    ["format.pretty", "oneline"],
    ["log.decorate", "full"],
    ["log.showSignature", "true"],
    ["log.diffMerges", "first-parent"],
    ["log.showRoot", "false"],
    ["log.date", "human"],
  ]) {
    git(repo, ["config", k, v]);
  }

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalCfg;
  try {
    const { cmd, calls } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.deepEqual(res.findings, []);
    // rootCommit MUST be in patches!
    assert.ok(res.patches.some((p) => p.file === "orphan.txt"), `expected orphan.txt in patches: ${JSON.stringify(res.patches)}`);

    // (в) Verify SCAN_LOG_FLAGS & no --pretty=format:/--format=
    const logCall = calls.find((c) => c.cmdName === "git" && c.args.includes("log") && c.args.includes("-p"));
    assert.ok(logCall);
    for (const fl of SCAN_LOG_FLAGS) assert.ok(logCall!.args.includes(fl));
    assert.ok(!logCall!.args.some((a) => a.startsWith("--format") || a.includes("pretty=format:") || a.includes("pretty=tformat:")));

    const glCall = calls.find((c) => c.cmdName === "gitleaks");
    assert.ok(glCall);
    const logOptsIdx = glCall!.args.indexOf("--log-opts");
    assert.ok(logOptsIdx >= 0);
    const logOptsStr = glCall!.args[logOptsIdx + 1]!;
    for (const fl of SCAN_LOG_FLAGS) assert.ok(logOptsStr.includes(fl));
    assert.ok(glCall!.opts?.env?.GIT_CONFIG_COUNT === String(SCAN_GIT_CONFIG.length));
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
  }

  // (г) strict header validation unit + range rejection tests -> scan-failed
  assert.throws(() => parseLogPatchSections(`commit ${headSha.slice(0, 8)}\n`), /malformed git log commit header/);
  assert.throws(() => parseLogPatchSections(`commit ${headSha} (HEAD -> main)\n`), /malformed git log commit header/);
  assert.throws(() => parseLogPatchSections(`commit notasha\n`), /malformed git log commit header/);

  for (const badLog of [
    `commit ${headSha.slice(0, 7)}\n\n`,
    `commit ${headSha} (HEAD -> main)\n\n`,
    `commit ${rootCommit}\n\n`, // wrong traversal order (missing latest commits)
  ]) {
    const { cmd } = makeWrappedCmd({
      gitleaksJson: [],
      onRun(name, args) {
        if (name === "git" && args.includes("log") && args.includes("-p")) {
          return { exitCode: 0, stdout: badLog, stderr: "", timedOut: false };
        }
        return null;
      },
    });
    await assert.rejects(
      scanReleaseRange(cmd, {
        repoPath: repo,
        baseSha,
        headSha,
        commits: readCommits(repo, baseSha, headSha),
        leaks: BLOCK_LEAKS,
        identity: RESOLVED_ID,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );
  }

  // (д) gitleaks Commit validation: empty, short, out-of-range -> scan-failed
  for (const badCommit of ["", headSha.slice(0, 7), "0".repeat(40)]) {
    const { cmd } = makeWrappedCmd({
      gitleaksJson: [{ File: "main.txt", StartLine: 1, EndLine: 1, RuleID: "npm-access-token", Commit: badCommit }],
    });
    await assert.rejects(
      runGitleaks(cmd, repo, baseSha, headSha, T_RU, [], { rangeCommits: new Set([headSha]) }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.12 п.2-4 / §37.14: merge commits, E(M), R(M, p), empty -m sections, .gitattributes in merge
// ────────────────────────────────────────────────────────────────────────

test("§37.12 / §37.14 (а)-(д), (ж)-(и) & §37.11 merge cases: evil merge resolution, clean merges, empty -m sections, oracle", async () => {
  // (а) evil merge adds secret only in merge resolution then next commit deletes it!
  {
    const tmp = makeTempDir("orch-sc-merge-evil-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", "b1"]);
    commitFiles(repo, { "b1.txt": "b1\n" }, "b1");
    git(repo, ["checkout", "-q", "main"]);
    commitFiles(repo, { "m1.txt": "m1\n" }, "m1");
    // Merge --no-commit and inject evil.md only in merge M!
    git(repo, ["merge", "--no-commit", "--no-ff", "b1"]);
    writeFileSync(join(repo, "evil.md"), `stripe=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\nghp=${LEAK_GHP_SECRET}\n`);
    git(repo, ["add", "evil.md"]);
    git(repo, ["commit", "-q", "--no-edit"]);
    const mergeSha = git(repo, ["rev-parse", "HEAD"]);
    // Delete evil.md in head commit so range diff is clean!
    const headSha = commitFiles(repo, { "evil.md": null }, "cleanup");

    // Test with real gitleaks if installed, plus oracle WITHOUT -m returning []!
    const { cmd, calls } = makeWrappedCmd({
      passThroughGitleaks: hasGitleaks(),
      gitleaksJson: [{ File: "evil.md", StartLine: 1, EndLine: 1, RuleID: "stripe-access-token", Commit: mergeSha }],
    });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(res.findings.some((f) => f.rule === "github-token" && f.file === "evil.md"), "R(M, p) caught ghp");
    assert.ok(res.findings.some((f) => f.rule.includes("stripe") && f.file === "evil.md"), "gitleaks -m caught stripe");

    // (ж) logger confirms 2-tree diff-tree for merge, ZERO single-tree diff-tree <M>, ZERO --cc
    const diffTreeCalls = calls.filter((c) => c.cmdName === "git" && c.args.includes("diff-tree"));
    assert.ok(diffTreeCalls.some((c) => c.args.slice(-2).every((x) => /^[0-9a-f]{40}$/.test(x))));
    assert.ok(!diffTreeCalls.some((c) => c.args.at(-1) === mergeSha && !/^[0-9a-f]{40}$/.test(c.args.at(-2) ?? "")));
    assert.ok(!calls.some((c) => c.args.includes("--cc")));

    if (hasGitleaks()) {
      const glCall = calls.find((c) => c.cmdName === "gitleaks");
      assert.ok(glCall!.args[glCall!.args.indexOf("--log-opts") + 1]!.includes("-m"));
      // Oracle: run gitleaks WITHOUT -m on the same range -> returns [] (proving test actually relies on -m!)
      const noMergeOut = execFileSync(
        "gitleaks",
        ["git", "--no-banner", "--redact", "--exit-code", "0", "-f", "json", "-r", "-", `--log-opts=--no-renames ${baseSha}..${headSha}`, repo],
        { encoding: "utf8" },
      ).trim();
      assert.deepEqual(JSON.parse(noMergeOut || "[]"), []);
    }

    // (г) info/attributes evil.md -diff in evil merge deleted before head -> attribute-hides-content + patch-hides-content
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "evil.md -diff\n");
    const attrRes = await scanReleaseRange(makeWrappedCmd({ gitleaksJson: [] }).cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(attrRes.findings.some((f) => f.rule === "attribute-hides-content" && f.file === "evil.md"));
    assert.ok(attrRes.findings.some((f) => f.rule === "patch-hides-content" && f.file === "evil.md"));
  }

  // (б) token inserted into middle of conflicting/edited file -> exact line, deduplicated to 1 finding
  {
    const tmp = makeTempDir("orch-sc-merge-mid-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    commitFiles(repo, { "doc.txt": "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n" }, "lines");
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", "b"]);
    commitFiles(repo, { "doc.txt": "line1\nb-changed\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n" }, "b edit");
    git(repo, ["checkout", "-q", "main"]);
    commitFiles(repo, { "doc.txt": "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nm-changed\n" }, "m edit");
    git(repo, ["merge", "-q", "--no-commit", "--no-ff", "b"]);
    writeFileSync(
      join(repo, "doc.txt"),
      `line1\nb-changed\nline3\nline4\nline5\n${LEAK_GHP_SECRET}\nline7\nline8\nline9\nm-changed\n`,
    );
    git(repo, ["add", "doc.txt"]);
    git(repo, ["commit", "-q", "-m", "resolve with secret on line 6"]);
    const mergeSha = git(repo, ["rev-parse", "HEAD"]);

    // Mock gitleaks returning duplicate findings for both parents (-m)
    const { cmd } = makeWrappedCmd({
      gitleaksJson: [
        { File: "doc.txt", StartLine: 6, EndLine: 6, RuleID: "github-pat", Commit: mergeSha },
        { File: "doc.txt", StartLine: 6, EndLine: 6, RuleID: "github-pat", Commit: mergeSha },
      ],
    });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha: mergeSha,
      commits: readCommits(repo, baseSha, mergeSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    const gl = res.findings.filter((f) => f.rule === "gitleaks:github-pat");
    assert.equal(gl.length, 1);
    assert.equal(gl[0]!.line, 6);
    const pl = res.findings.filter((f) => f.rule === "github-token");
    assert.equal(pl.length, 1);
    assert.equal(pl[0]!.line, 6);
  }

  // (в), (з), (и): clean merge with published secret in target, merge --no-ff (M = P2), merge -s ours (M = P1), all-equal merge
  {
    const tmp = makeTempDir("orch-sc-merge-empty-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    // Simulate origin/main moving ahead with a published secret in upstream.md + safe .gitattributes
    const pubBase = commitFiles(repo, { "upstream.md": `stripe=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`, ".gitattributes": "* text=auto\n" }, "published secret");
    // Branch branched from base BEFORE pubBase
    git(repo, ["checkout", "-q", "-b", "feat", `${pubBase}~1`]);
    commitFiles(repo, { "feat.txt": "feat\n" }, "feat");
    // Merge published pubBase into feat (M takes upstream.md & .gitattributes untouched from P2)
    git(repo, ["merge", "-q", "--no-ff", "-m", "merge pub", pubBase]);
    const m1 = git(repo, ["rev-parse", "HEAD"]);
    // Also merge --no-ff an ancestor-compatible fast branch so tree(M) == tree(P2) (empty (M, P2) section!)
    git(repo, ["checkout", "-q", "-b", "ffbranch"]);
    const p2 = commitFiles(repo, { "ff.txt": "ff\n" }, "ff");
    git(repo, ["checkout", "-q", "feat"]);
    git(repo, ["merge", "-q", "--no-ff", "-m", "no-ff m=p2", "ffbranch"]);
    const mNoFf = git(repo, ["rev-parse", "HEAD"]);
    // Also merge -s ours (tree(M) == tree(P1), empty (M, P1) section!)
    git(repo, ["checkout", "-q", "-b", "ours-side", mNoFf]);
    commitFiles(repo, { "discarded.md": "discarded\n" }, "discarded");
    git(repo, ["checkout", "-q", "feat"]);
    git(repo, ["merge", "-q", "-s", "ours", "-m", "ours", "ours-side"]);
    const headSha = git(repo, ["rev-parse", "HEAD"]);

    // Parent filter MUST drop gitleaks finding reported at m1 & mNoFf (unchanged from P2!), keep parent p2 only if reported on p2
    const { cmd } = makeWrappedCmd({
      gitleaksJson: [
        { File: "upstream.md", StartLine: 1, EndLine: 1, RuleID: "stripe-access-token", Commit: m1 },
        { File: "ff.txt", StartLine: 1, EndLine: 1, RuleID: "stripe-access-token", Commit: mNoFf },
      ],
    });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha: pubBase,
      headSha,
      commits: readCommits(repo, pubBase, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.deepEqual(res.findings, [], `expected clean merge/empty-section scan, got: ${JSON.stringify(res.findings)}`);
  }

  // (и2) stub omitting (M, P_i) when diff-tree is non-empty -> scan-failed!
  {
    const tmp = makeTempDir("orch-sc-merge-skip-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    git(repo, ["checkout", "-q", "-b", "b"]);
    const p2 = commitFiles(repo, { "b.txt": "b\n" }, "b");
    git(repo, ["checkout", "-q", "main"]);
    const p1 = commitFiles(repo, { "a.txt": "a\n" }, "a");
    git(repo, ["merge", "-q", "--no-ff", "-m", "m", "b"]);
    const mSha = git(repo, ["rev-parse", "HEAD"]);

    const { cmd } = makeWrappedCmd({
      gitleaksJson: [],
      onRun(name, args) {
        if (name === "git" && args.includes("log") && args.includes("-p")) {
          // Pretend log -p omitted (mSha, p2) even though diff-tree(p2, mSha) is non-empty!
          return {
            exitCode: 0,
            stdout: [
              `commit ${mSha} (from ${p1})`,
              "Author: A <a@b.c>",
              "Date: Mon Jan 1 00:00:00 2024 +0000",
              "",
              "    m",
              "",
              `commit ${p1}`,
              "Author: A <a@b.c>",
              "Date: Mon Jan 1 00:00:00 2024 +0000",
              "",
              "    a",
              "",
              "diff --git a/a.txt b/a.txt",
              "new file mode 100644",
              "--- /dev/null",
              "+++ b/a.txt",
              "@@ -0,0 +1 @@",
              "+a",
              `commit ${p2}`,
              "Author: A <a@b.c>",
              "Date: Mon Jan 1 00:00:00 2024 +0000",
              "",
              "    b",
              "",
              "diff --git a/b.txt b/b.txt",
              "new file mode 100644",
              "--- /dev/null",
              "+++ b/b.txt",
              "@@ -0,0 +1 @@",
              "+b",
              "",
            ].join("\n"),
            stderr: "",
            timedOut: false,
          };
        }
        return null;
      },
    });
    await assert.rejects(
      scanReleaseRange(cmd, {
        repoPath: repo,
        baseSha,
        headSha: mSha,
        commits: readCommits(repo, baseSha, mSha),
        leaks: BLOCK_LEAKS,
        identity: RESOLVED_ID,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );
  }
});

// ────────────────────────────────────────────────────────────────────────
// §37.12 п.1-3 / §37.14: path matching (quotes/tabs/non-ASCII) & renames
// ────────────────────────────────────────────────────────────────────────

test("§37.12 / §37.14: special path characters + renames in range & merge + R100/C100 stub", async () => {
  const tmp = makeTempDir("orch-sc-ren-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  git(repo, ["config", "diff.renames", "copies"]);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const headSha = commitFiles(
    repo,
    {
      'docs/q"x\ty.md': `tok1=${LEAK_GHP_SECRET}\n`,
      "docs/файл пробел.md": "clean utf8 path\n",
      "docs/move_src.md": `secret_keep=${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}\n`,
    },
    "special + src",
  );
  git(repo, ["mv", "docs/move_src.md", "docs/move_dst.md"]);
  git(repo, ["commit", "-q", "-m", "mv secret"]);
  const mvHead = git(repo, ["rev-parse", "HEAD"]);

  const { cmd, calls } = makeWrappedCmd({
    passThroughGitleaks: hasGitleaks(),
    gitleaksJson: [
      { File: "docs/move_dst.md", StartLine: 1, EndLine: 1, RuleID: "stripe-access-token", Commit: mvHead },
    ],
  });
  const res = await scanReleaseRange(cmd, {
    repoPath: repo,
    baseSha,
    headSha: mvHead,
    commits: readCommits(repo, baseSha, mvHead),
    leaks: BLOCK_LEAKS,
    identity: RESOLVED_ID,
  });
  // No false patch-hides-content on special chars or utf-8 or renamed file!
  assert.ok(!res.findings.some((f) => f.rule === "patch-hides-content"));
  // Special quoted path unescaped properly in secret finding
  assert.ok(res.findings.some((f) => f.file === 'docs/q"x\ty.md' && f.rule === "github-token"));
  // Renamed file caught at new path!
  assert.ok(res.findings.some((f) => f.file === "docs/move_dst.md" && f.rule.includes("stripe")));
  // Audit packet diff shows full moved file under new path
  assert.match(res.diff, /\+\+\+ b\/docs\/move_dst\.md/);
  // No -M/-C/-B/--find-renames/--find-copies in any git call, and --no-renames present
  for (const c of calls.filter((x) => {
    if (x.cmdName !== "git") return false;
    const ga = x.args[0] === "-C" ? x.args.slice(2) : x.args;
    return !ga.includes("check-attr") && (ga.includes("diff") || ga.includes("diff-tree") || ga.includes("log"));
  })) {
    const gitArgs = c.args[0] === "-C" ? c.args.slice(2) : c.args;
    assert.ok(gitArgs.includes("--no-renames"), `missing --no-renames in ${c.args.join(" ")}`);
    for (const bad of ["-M", "-C", "-B", "--find-renames", "--find-copies", "--find-copies-harder"]) {
      assert.ok(!gitArgs.includes(bad), `unexpected ${bad} in ${c.args.join(" ")}`);
    }
  }

  // R100 / C100 in inventory -> scan-failed
  for (const code of ["R100", "C100"]) {
    const { cmd: badCmd } = makeWrappedCmd({
      gitleaksJson: [],
      onRun(name, args) {
        if (name === "git" && args.includes("diff") && args.includes("--raw")) {
          const out = `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} ${code}\0docs/a.md\0docs/b.md\0`;
          return { exitCode: 0, stdout: out, stdoutBuffer: Buffer.from(out, "utf8"), stderr: "", timedOut: false };
        }
        return null;
      },
    });
    await assert.rejects(
      scanReleaseRange(badCmd, {
        repoPath: repo,
        baseSha,
        headSha: mvHead,
        commits: readCommits(repo, baseSha, mvHead),
        leaks: BLOCK_LEAKS,
        identity: RESOLVED_ID,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );
  }
});

test("§37.12 / PLUG-478: scanReleaseRange structural cat-file commit reader catches leaks after \\x1e, \\x1f, and control bytes in author/committer", async () => {
  const tmp = makeTempDir("orch-sc-catfile-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
  const c1 = execFileSync(
    "git",
    [
      "-C",
      repo,
      "commit-tree",
      tree,
      "-p",
      baseSha,
      "-m",
      `clean subject\n\x1einjected\n${LEAK_PERSONAL_EMAIL}\n\x1f${LEAK_HOME_PATH}`,
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Agent\x1eEvil",
        GIT_AUTHOR_EMAIL: LEAK_PERSONAL_EMAIL,
        GIT_COMMITTER_NAME: "Agent\x1fEvil",
        GIT_COMMITTER_EMAIL: "agent@bb.local",
      },
    },
  ).trim();
  git(repo, ["update-ref", "refs/heads/main", c1]);

  const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
  const res = await scanReleaseRange(cmd, {
    repoPath: repo,
    baseSha,
    headSha: c1,
    leaks: BLOCK_LEAKS,
    identity: RESOLVED_ID,
  });
  assert.ok(res.findings.some((f) => f.rule === "personal-email"));
  assert.ok(res.findings.some((f) => f.rule === "home-path"));
  assert.ok(res.findings.some((f) => f.rule === "commit-identity"));

  // Malformed cat-file commit -> scan-failed (fail-closed)
  const { cmd: badCmd } = makeWrappedCmd({
    gitleaksJson: [],
    onRun(name, args) {
      if (name === "git" && args.includes("cat-file") && args.includes("commit")) {
        return { exitCode: 0, stdout: "broken", stderr: "", timedOut: false };
      }
      return null;
    },
  });
  await assert.rejects(
    scanReleaseRange(badCmd, {
      repoPath: repo,
      baseSha,
      headSha: c1,
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    }),
    (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
  );
});

test("§37.12 / PLUG-478: commit encoding header rejects non-ASCII-compatible encodings fail-closed and scans raw+decoded views", async () => {
  // 1) Even-length ASCII commit message with i18n.commitEncoding=UTF-16LE + personal email + /home path
  {
    const tmp = makeTempDir("orch-sc-enc-utf16-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "f.txt"), "ok\n");
    git(repo, ["add", "f.txt"]);
    // Build even-length ASCII body with email and home path
    let msg = `fix ${LEAK_PERSONAL_EMAIL} ${LEAK_HOME_PATH}`;
    if ((Buffer.byteLength(msg, "utf8") + 1) % 2 !== 0) msg += "x";
    git(repo, ["-c", "i18n.commitEncoding=UTF-16LE", "commit", "-q", "-m", msg]);
    const headSha = git(repo, ["rev-parse", "HEAD"]);
    const rawCommit = execFileSync("git", ["-C", repo, "cat-file", "commit", headSha]);

    // allowEncodingHeader: true -> fail-closed
    assert.throws(
      () => parseRawCommitObject(headSha, rawCommit, { allowEncodingHeader: true }),
      /non-ASCII-compatible encoding/i,
    );
    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    await assert.rejects(
      scanReleaseRange(cmd, {
        repoPath: repo,
        baseSha,
        headSha,
        leaks: BLOCK_LEAKS,
        identity: RESOLVED_ID,
      }),
      (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
    );

    // allowEncodingHeader: false (bootstrap mode) -> fail-closed on non-UTF-8 encoding
    assert.throws(
      () => parseRawCommitObject(headSha, rawCommit, { allowEncodingHeader: false }),
      /unsupported non-UTF-8 encoding/i,
    );
  }

  // 2) Other non-ASCII-compatible encodings (UTF-16BE, UTF-32, ISO-2022-JP, UTF-7, Shift_JIS, bogus) -> scan-failed
  for (const enc of ["UTF-16", "UTF-16BE", "UTF-32", "ISO-2022-JP", "UTF-7", "Shift_JIS", "bogus-charset"]) {
    const fakeSha = "a".repeat(40);
    const raw = Buffer.from(
      `tree ${"b".repeat(40)}\nauthor Agent <agent@bb.local> 1700000000 +0000\ncommitter Agent <agent@bb.local> 1700000000 +0000\nencoding ${enc}\n\nclean body\n`,
      "utf8",
    );
    assert.throws(
      () => parseRawCommitObject(fakeSha, raw, { allowEncodingHeader: true }),
      /unsupported.*encoding/i,
      `expected ${enc} to be rejected`,
    );
  }

  // 2b) Bootstrap mode (allowEncodingHeader: false): only absent or explicit utf-8/utf8 (case-insensitive) allowed
  {
    const fakeSha = "a".repeat(40);
    for (const badEnc of ["ISO-2022-JP", "UTF-7", "UTF-16LE", "UTF-16BE", "latin1", "gbk"]) {
      const raw = Buffer.from(
        `tree ${"b".repeat(40)}\nauthor Agent <agent@bb.local> 1700000000 +0000\ncommitter Agent <agent@bb.local> 1700000000 +0000\nencoding ${badEnc}\n\nclean body\n`,
        "utf8",
      );
      assert.throws(
        () => parseRawCommitObject(fakeSha, raw, { allowEncodingHeader: false }),
        /unsupported non-UTF-8 encoding/i,
        `bootstrap should reject ${badEnc}`,
      );
    }
    for (const okEnc of [null, "utf-8", "UTF-8", "utf8", "UTF8"]) {
      const encLine = okEnc === null ? "" : `encoding ${okEnc}\n`;
      const raw = Buffer.from(
        `tree ${"b".repeat(40)}\nauthor Agent <agent@bb.local> 1700000000 +0000\ncommitter Agent <agent@bb.local> 1700000000 +0000\n${encLine}\nclean body\n`,
        "utf8",
      );
      const parsed = parseRawCommitObject(fakeSha, raw, { allowEncodingHeader: false });
      assert.equal(parsed.body, "clean body\n");
    }
  }

  // 2c) Duplicate or empty encoding header -> rejected in both modes and wrapped as scan-failed by readCommitMetaByShas
  {
    const fakeSha = "c".repeat(40);
    const dupRaw = Buffer.from(
      `tree ${"b".repeat(40)}\nauthor Agent <agent@bb.local> 1700000000 +0000\ncommitter Agent <agent@bb.local> 1700000000 +0000\nencoding utf-8\nencoding utf-8\n\nclean body\n`,
      "utf8",
    );
    const emptyRaw = Buffer.from(
      `tree ${"b".repeat(40)}\nauthor Agent <agent@bb.local> 1700000000 +0000\ncommitter Agent <agent@bb.local> 1700000000 +0000\nencoding   \n\nclean body\n`,
      "utf8",
    );
    for (const allowEncodingHeader of [true, false]) {
      assert.throws(
        () => parseRawCommitObject(fakeSha, dupRaw, { allowEncodingHeader }),
        /duplicate encoding header/i,
      );
      assert.throws(
        () => parseRawCommitObject(fakeSha, emptyRaw, { allowEncodingHeader }),
        /empty encoding header/i,
      );
      for (const [label, rawBuf] of [["duplicate", dupRaw], ["empty", emptyRaw]] as const) {
        const stubCmd: CmdRunner = {
          run: async () => ({
            exitCode: 0,
            stdout: rawBuf.toString("utf8"),
            stdoutBuffer: rawBuf,
            stderr: "",
            timedOut: false,
          }),
        };
        await assert.rejects(
          readCommitMetaByShas(stubCmd, "/tmp", [fakeSha], { allowEncodingHeader }),
          (e: unknown) => e instanceof OrchestratorError && e.code === "scan-failed",
          `${label} encoding header (allow=${allowEncodingHeader})`,
        );
      }
    }
  }

  // 3) ASCII-compatible multi-byte encoding (GBK) where lead byte \x81 swallows ASCII '@'/'a' -> rawBody still catches leaks!
  {
    const tmp = makeTempDir("orch-sc-enc-gbk-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);
    const tree = git(repo, ["rev-parse", "HEAD^{tree}"]);
    const bodyBuf = Buffer.concat([
      Buffer.from("clean ", "utf8"),
      Buffer.from([0x81]),
      Buffer.from("testhost-gbk ", "utf8"),
      Buffer.from([0x81, 0x41]),
      Buffer.from(` ${LEAK_PERSONAL_EMAIL} ${LEAK_HOME_PATH}\n`, "utf8"),
    ]);
    const headSha = execFileSync(
      "git",
      ["-C", repo, "-c", "i18n.commitEncoding=gbk", "commit-tree", tree, "-p", baseSha, "-F", "-"],
      {
        input: bodyBuf,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Agent",
          GIT_AUTHOR_EMAIL: "agent@bb.local",
          GIT_COMMITTER_NAME: "Agent",
          GIT_COMMITTER_EMAIL: "agent@bb.local",
        },
      },
    ).trim();
    git(repo, ["update-ref", "refs/heads/main", headSha]);

    const rawCommit = execFileSync("git", ["-C", repo, "cat-file", "commit", headSha]);
    const parsed = parseRawCommitObject(headSha, rawCommit, { allowEncodingHeader: true });
    assert.ok(parsed.rawBody !== undefined && parsed.rawBody !== parsed.body);
    assert.ok(!parsed.body.includes("testhost-gbk"), "GBK lead byte swallowed 't' in decoded body");
    assert.ok(parsed.rawBody.includes("testhost-gbk"), "rawBody preserves ASCII hostname");

    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
      hostname: "testhost-gbk",
    });
    assert.ok(res.findings.some((f) => f.rule === "hostname"), `got: ${JSON.stringify(res.findings)}`);
    assert.ok(res.findings.some((f) => f.rule === "personal-email"), `got: ${JSON.stringify(res.findings)}`);
    assert.ok(res.findings.some((f) => f.rule === "home-path"), `got: ${JSON.stringify(res.findings)}`);
  }
});

test("§37.11 / §37.12 / PLUG-478: typechange T included in inventory, check-attr, patch completeness, .gitattributes, and merge E(M)", async () => {
  // 1) regular -> symlink -> regular with secret -> deletion + info/attributes '* -diff'
  {
    const tmp = makeTempDir("orch-sc-typechange-hide-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    commitFiles(repo, { "secret.txt": "clean init\n" }, "init secret.txt");
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    // Commit 1: regular -> symlink (T)
    rmSync(join(repo, "secret.txt"));
    symlinkSync("target.txt", join(repo, "secret.txt"));
    git(repo, ["add", "secret.txt"]);
    git(repo, ["commit", "-q", "-m", "regular to symlink"]);

    // Commit 2: symlink -> regular with secret (T)
    rmSync(join(repo, "secret.txt"));
    writeFileSync(join(repo, "secret.txt"), `tok=${LEAK_GHP_SECRET}\n`);
    git(repo, ["add", "secret.txt"]);
    git(repo, ["commit", "-q", "-m", "symlink to regular with secret"]);

    // Commit 3: delete secret.txt (D)
    const headSha = commitFiles(repo, { "secret.txt": null }, "delete secret.txt");

    // Hide diffs via .git/info/attributes
    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "* -diff\n");

    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(
      res.findings.some((f) => f.rule === "attribute-hides-content" && f.file === "secret.txt"),
      `expected attribute-hides-content for T, got: ${JSON.stringify(res.findings)}`,
    );
    assert.ok(
      res.findings.some((f) => f.rule === "patch-hides-content" && f.file === "secret.txt"),
      `expected patch-hides-content for T, got: ${JSON.stringify(res.findings)}`,
    );
  }

  // 2) symlink -> regular with secret (without -diff) -> secret caught, NO false patch-hides-content
  {
    const tmp = makeTempDir("orch-sc-typechange-plain-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    symlinkSync("target.txt", join(repo, "link.txt"));
    git(repo, ["add", "link.txt"]);
    git(repo, ["commit", "-q", "-m", "add symlink"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    rmSync(join(repo, "link.txt"));
    writeFileSync(join(repo, "link.txt"), `tok=${LEAK_GHP_SECRET}\n`);
    git(repo, ["add", "link.txt"]);
    git(repo, ["commit", "-q", "-m", "symlink to regular"]);
    const headSha = commitFiles(repo, { "link.txt": null }, "delete link.txt");

    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(res.findings.some((f) => f.rule === "github-token" && f.file === "link.txt"));
    assert.ok(!res.findings.some((f) => f.rule === "patch-hides-content"));
  }

  // 3) symlink -> regular on .gitattributes (status T) -> gitattributes-unsafe caught
  {
    const tmp = makeTempDir("orch-sc-typechange-attr-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    symlinkSync("other", join(repo, ".gitattributes"));
    git(repo, ["add", ".gitattributes"]);
    git(repo, ["commit", "-q", "-m", "symlink .gitattributes"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    rmSync(join(repo, ".gitattributes"));
    writeFileSync(join(repo, ".gitattributes"), "* -diff\n");
    git(repo, ["add", ".gitattributes"]);
    git(repo, ["commit", "-q", "-m", "typechange .gitattributes to unsafe file"]);
    const headSha = git(repo, ["rev-parse", "HEAD"]);

    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(
      res.findings.some((f) => f.rule === "gitattributes-unsafe" && f.file === ".gitattributes"),
      `expected gitattributes-unsafe on T, got: ${JSON.stringify(res.findings)}`,
    );
  }

  // 3b) regular -> symlink (mode 120000, status T) AND added symlink (mode 120000, status A) on .gitattributes -> gitattributes-unsafe (mode-120000)
  {
    const tmp = makeTempDir("orch-sc-attr-symlink-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    const baseA = git(repo, ["rev-parse", "HEAD"]);
    symlinkSync("target", join(repo, ".gitattributes"));
    git(repo, ["add", ".gitattributes"]);
    git(repo, ["commit", "-q", "-m", "add symlink .gitattributes"]);
    const headA = git(repo, ["rev-parse", "HEAD"]);

    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const resA = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha: baseA,
      headSha: headA,
      commits: readCommits(repo, baseA, headA),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(
      resA.findings.some(
        (f) => f.rule === "gitattributes-unsafe" && f.file === ".gitattributes" && f.problem.includes("mode-120000"),
      ),
      `expected gitattributes-unsafe mode-120000 on A, got: ${JSON.stringify(resA.findings)}`,
    );

    // Replace with safe regular file, then typechange regular -> symlink (T, mode 120000)
    rmSync(join(repo, ".gitattributes"));
    writeFileSync(join(repo, ".gitattributes"), "* linguist-documentation\n");
    git(repo, ["add", ".gitattributes"]);
    git(repo, ["commit", "-q", "-m", "safe regular .gitattributes"]);
    const baseT = git(repo, ["rev-parse", "HEAD"]);

    rmSync(join(repo, ".gitattributes"));
    symlinkSync("target", join(repo, ".gitattributes"));
    git(repo, ["add", ".gitattributes"]);
    git(repo, ["commit", "-q", "-m", "typechange .gitattributes to symlink"]);
    const headT = git(repo, ["rev-parse", "HEAD"]);

    const resT = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha: baseT,
      headSha: headT,
      commits: readCommits(repo, baseT, headT),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(
      resT.findings.some(
        (f) => f.rule === "gitattributes-unsafe" && f.file === ".gitattributes" && f.problem.includes("mode-120000"),
      ),
      `expected gitattributes-unsafe mode-120000 on T, got: ${JSON.stringify(resT.findings)}`,
    );
  }

  // 4) Merge commit with T against both parents (E(M)) + info/attributes '* -diff' -> caught
  {
    const tmp = makeTempDir("orch-sc-typechange-merge-");
    const repo = join(tmp, "repo");
    initRepo(repo);
    symlinkSync("target", join(repo, "m.txt"));
    git(repo, ["add", "m.txt"]);
    git(repo, ["commit", "-q", "-m", "add symlink m.txt"]);
    const baseSha = git(repo, ["rev-parse", "HEAD"]);

    git(repo, ["checkout", "-q", "-b", "side", baseSha]);
    commitFiles(repo, { "side.txt": "side\n" }, "side");
    git(repo, ["checkout", "-q", "main"]);
    commitFiles(repo, { "main.txt": "main\n" }, "main");

    git(repo, ["merge", "-q", "--no-commit", "--no-ff", "side"]);
    rmSync(join(repo, "m.txt"));
    writeFileSync(join(repo, "m.txt"), `tok=${LEAK_GHP_SECRET}\n`);
    git(repo, ["add", "m.txt"]);
    git(repo, ["commit", "-q", "-m", "merge typechange m.txt"]);
    const headSha = commitFiles(repo, { "m.txt": null }, "cleanup m.txt");

    mkdirSync(join(repo, ".git", "info"), { recursive: true });
    writeFileSync(join(repo, ".git", "info", "attributes"), "* -diff\n");

    const { cmd } = makeWrappedCmd({ gitleaksJson: [] });
    const res = await scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits: readCommits(repo, baseSha, headSha),
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    });
    assert.ok(
      res.findings.some((f) => f.rule === "attribute-hides-content" && f.file === "m.txt"),
      `expected attribute-hides-content in merge E(M), got: ${JSON.stringify(res.findings)}`,
    );
    assert.ok(
      res.findings.some((f) => f.rule === "patch-hides-content" && f.file === "m.txt"),
      `expected patch-hides-content in merge E(M), got: ${JSON.stringify(res.findings)}`,
    );
  }

  // 5) parseRawDiffZ rejects unexpected diff statuses (e.g. U) fail-closed
  assert.throws(
    () => parseRawDiffZ(`:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} U\0file.txt\0`),
    /unexpected diff status U/,
  );
});

test("§37.12 / PLUG-478: readCommitMetaByShas and scanReleaseRange reject duplicate or mismatched commit SHAs fail-closed", async () => {
  const tmp = makeTempDir("orch-sc-sha-mismatch-");
  const repo = join(tmp, "repo");
  initRepo(repo);
  const baseSha = git(repo, ["rev-parse", "HEAD"]);
  const c1 = commitFiles(repo, { "a.txt": "one\n" }, "commit 1");
  const c2 = commitFiles(repo, { "b.txt": "two\n" }, "commit 2");
  const { cmd } = makeWrappedCmd({ gitleaksJson: [] });

  // 1) readCommitMetaByShas: duplicate SHA -> scan-failed
  await assert.rejects(
    readCommitMetaByShas(cmd, repo, [c2, c2]),
    (e: unknown) =>
      e instanceof OrchestratorError &&
      e.code === "scan-failed" &&
      /duplicate commit SHA/i.test(e.message),
  );

  // 2) readCommitMetaByShas: invalid SHA -> scan-failed
  await assert.rejects(
    readCommitMetaByShas(cmd, repo, ["not-a-valid-sha"]),
    (e: unknown) =>
      e instanceof OrchestratorError &&
      e.code === "scan-failed" &&
      /invalid commit SHA/i.test(e.message),
  );

  const realMeta = readCommits(repo, baseSha, c2);
  assert.equal(realMeta.length, 2);

  // 3) scanReleaseRange: duplicate SHA in provided commits -> scan-failed
  await assert.rejects(
    scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha: c2,
      commits: [realMeta[0]!, realMeta[0]!],
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    }),
    (e: unknown) =>
      e instanceof OrchestratorError &&
      e.code === "scan-failed" &&
      /duplicate commit metadata SHA/i.test(e.message),
  );

  // 4) scanReleaseRange: missing commit in provided commits -> scan-failed
  await assert.rejects(
    scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha: c2,
      commits: [realMeta[0]!],
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    }),
    (e: unknown) =>
      e instanceof OrchestratorError &&
      e.code === "scan-failed" &&
      /commit metadata mismatch/i.test(e.message),
  );

  // 5) scanReleaseRange: foreign/mismatched SHA in provided commits -> scan-failed
  await assert.rejects(
    scanReleaseRange(cmd, {
      repoPath: repo,
      baseSha,
      headSha: c2,
      commits: [
        realMeta[0]!,
        { ...realMeta[1]!, sha: "f".repeat(40) },
      ],
      leaks: BLOCK_LEAKS,
      identity: RESOLVED_ID,
    }),
    (e: unknown) =>
      e instanceof OrchestratorError &&
      e.code === "scan-failed" &&
      /commit metadata mismatch/i.test(e.message),
  );
});
