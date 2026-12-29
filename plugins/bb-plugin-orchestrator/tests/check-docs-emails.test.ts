import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DOCS_EMAIL_ALLOWED_MODEL_LABEL,
  DOCS_EMAIL_ALLOWED_TRAIL_HYPHEN,
  DOCS_EMAIL_CYRILLIC,
  DOCS_EMAIL_CYRILLIC_DOMAIN,
  DOCS_EMAIL_CYRILLIC_LOCAL,
  DOCS_EMAIL_DOUBLE_DISALLOWED,
  DOCS_EMAIL_ENC_BACKSLASH,
  DOCS_EMAIL_ENC_COMMAT,
  DOCS_EMAIL_ENC_COMMAT_UPPER,
  DOCS_EMAIL_ENC_DEC,
  DOCS_EMAIL_ENC_HEX,
  DOCS_EMAIL_ENC_HEX_UPPER,
  DOCS_EMAIL_ENC_PERCENT,
  DOCS_EMAIL_ENC_PERCENT_UPPER,
  DOCS_EMAIL_HYPHEN_TLD,
  DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
  DOCS_EMAIL_HYPHEN_TLD_LOCAL,
  DOCS_EMAIL_INVALID_TRAIL,
  DOCS_EMAIL_INVALID_TRAIL_HYPHEN,
  DOCS_EMAIL_MIXED_LINE,
  DOCS_EMAIL_PREFIX_HYPHEN,
  DOCS_EMAIL_PREFIX_HYPHEN_DOMAIN,
  DOCS_EMAIL_PREFIX_SPOOF,
  DOCS_EMAIL_PREFIX_SPOOF_DOMAIN,
  DOCS_EMAIL_PREFIX_SPOOF_TRAIL_HYPHEN,
  DOCS_EMAIL_SUBDOMAIN,
  DOCS_EMAIL_SUBDOMAIN_DOMAIN,
  DOCS_EMAIL_TRAIL_DOT_DIGIT_DISALLOWED,
  DOCS_EMAIL_TRAIL_DOT_HYPHEN_DISALLOWED,
  DOCS_EMAIL_TRAIL_DOT_YEAR_DISALLOWED,
  DOCS_EMAIL_TRAIL_ELLIPSIS_DISALLOWED,
  DOCS_EMAIL_TRAIL_HYPHEN_DISALLOWED,
  LEAK_PERSONAL_EMAIL,
} from "./fixtures/leak-samples.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..", "..");
const CHECK_PLUGINS_SRC = join(REPO_ROOT, "scripts", "check-changed-plugins.sh");
const CHECK_EMAILS_SRC = join(REPO_ROOT, "scripts", "check-docs-emails.mjs");

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.status}): ${res.stderr}`);
  }
  return res.stdout.trim();
}

function makeTempRepo(opts?: {
  withDocs?: boolean;
  withEmailsScript?: boolean;
  docsFiles?: Record<string, string | Buffer>;
}): string {
  const dir = mkdtempSync(join(tmpdir(), "bb-plug-614-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  mkdirSync(join(dir, "scripts"), { recursive: true });
  copyFileSync(CHECK_PLUGINS_SRC, join(dir, "scripts", "check-changed-plugins.sh"));
  chmodSync(join(dir, "scripts", "check-changed-plugins.sh"), 0o755);
  if (opts?.withEmailsScript !== false) {
    copyFileSync(CHECK_EMAILS_SRC, join(dir, "scripts", "check-docs-emails.mjs"));
  }
  writeFileSync(join(dir, "README.md"), "# Temp repo\n");
  if (opts?.withDocs !== false) {
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "docs", "base.md"), "Clean baseline doc.\n");
  }
  if (opts?.docsFiles) {
    for (const [rel, content] of Object.entries(opts.docsFiles)) {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "base"]);
  return dir;
}

function runCheckChanged(
  cwd: string,
  base = "main",
  extraEnv?: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("bash", ["scripts/check-changed-plugins.sh", base], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      BB_CHECK_NO_LOCK: "1",
      ...extraEnv,
    },
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

const MANDATED_FOOTER =
  "check-docs-emails: replace it with a neutral label (a1, a2) or an address at example.com; the address is not printed on purpose";

function runCheckEmails(
  cwd: string,
  args: string[] = [],
  opts?: { scriptPath?: string; extraEnv?: Record<string, string> },
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    process.execPath,
    [opts?.scriptPath ?? "scripts/check-docs-emails.mjs", ...args],
    {
      cwd,
      encoding: "utf8",
      env: opts?.extraEnv ? { ...process.env, ...opts.extraEnv } : process.env,
    },
  );
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  return lines[lines.length - 1] ?? "";
}

function findingLines(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .filter((l) => /^check-docs-emails: .+:\d+: email address not in the allowlist$/.test(l));
}

function assertNoLeak(
  output: string,
  forbidden: readonly string[],
  label: string,
): void {
  // Strip only the exact mandated footer line (§4 п.7) before checking
  // fragments like `EXAMPLE` or `example.com`.
  const scrubbed = output
    .split(/\r?\n/)
    .filter((line) => line !== MANDATED_FOOTER)
    .join("\n")
    .toLowerCase();
  for (const needle of forbidden) {
    assert.equal(
      scrubbed.includes(needle.toLowerCase()),
      false,
      `${label}: output leaked forbidden fragment (${needle.length} chars)`,
    );
  }
}

function makeFakePlugin(repo: string, name: string, markerPath: string): void {
  const dir = join(repo, "plugins", name);
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      name,
      private: true,
      scripts: {
        test: `node -e 'require("fs").writeFileSync(${JSON.stringify(markerPath)}, "ran")'`,
      },
    }),
  );
}

test("PLUG-614 E3 & E7: docs-only commit with disallowed email fails without leaking", () => {
  const personalDomain = LEAK_PERSONAL_EMAIL.slice(LEAK_PERSONAL_EMAIL.indexOf("@") + 1);
  const personalLocal = LEAK_PERSONAL_EMAIL.slice(0, LEAK_PERSONAL_EMAIL.indexOf("@"));
  const cases = [
    {
      name: "personal-provider",
      sample: LEAK_PERSONAL_EMAIL,
      forbidden: [LEAK_PERSONAL_EMAIL, personalLocal, personalDomain],
    },
    {
      name: "hyphen-tld",
      sample: DOCS_EMAIL_HYPHEN_TLD,
      forbidden: [
        DOCS_EMAIL_HYPHEN_TLD,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
      ],
    },
  ];

  for (const tc of cases) {
    const repo = makeTempRepo();
    try {
      git(repo, ["checkout", "-b", "docs-change"]);
      writeFileSync(
        join(repo, "docs", "note.md"),
        `Line 1\nLine 2\nContact: ${tc.sample}\nLine 4\n`,
      );
      git(repo, ["add", "docs/note.md"]);
      git(repo, ["commit", "-m", "docs leak"]);

      const res = runCheckChanged(repo, "main");
      assert.equal(res.status, 1, tc.name);
      assert.match(res.stderr, /check-docs-emails: docs\/note\.md:3: email address not in the allowlist/);
      assert.equal(lastNonEmptyLine(res.stderr), "check-changed-plugins: FAILED: docs-emails");
      assert.equal(res.stdout.includes("no plugins affected"), false, tc.name);
      assert.equal(res.stderr.includes("no plugins affected"), false, tc.name);
      assert.equal(findingLines(res.stderr).length, 1, tc.name);
      assertNoLeak(res.stdout + "\n" + res.stderr, tc.forbidden, tc.name);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("PLUG-614 E4: docs-only commit with allowlisted addresses passes and reports no plugins affected", () => {
  const repo = makeTempRepo();
  try {
    git(repo, ["checkout", "-b", "docs-allowed"]);
    writeFileSync(
      join(repo, "docs", "allowed.md"),
      [
        "user@example.com",
        "User@Example.COM",
        "123+user@users.noreply.github.com",
        "https://user:pass@attacker.tld/",
        "Sentence ending at user@example.com.",
      ].join("\n") + "\n",
    );
    git(repo, ["add", "docs/allowed.md"]);
    git(repo, ["commit", "-m", "docs allowed"]);

    const res = runCheckChanged(repo, "main");
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /check-docs-emails: OK \(\d+ files, binary skipped: 0\)/);
    assert.match(res.stdout, /no plugins affected/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PLUG-614 E5: non-email constructs pass", () => {
  const repo = makeTempRepo({
    docsFiles: {
      "docs/non-emails.md": [
        "@get-bb/plugin-sdk",
        "@get-bb/plugin-sdk@0.6.132",
        "pkg@1.2.3-beta.rc",
        "@thread:thr_demo",
        "https://host.test/@user",
        "user@localhost",
      ].join("\n") + "\n",
    },
  });
  try {
    const res = runCheckEmails(repo);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /check-docs-emails: OK/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PLUG-614 E6 & E7: allowlist bypasses, all 6 separators, Cyrillic, mixed line, trailing invalid label", () => {
  const bypassCases = [
    {
      name: "subdomain",
      line: DOCS_EMAIL_SUBDOMAIN,
      forbidden: [DOCS_EMAIL_SUBDOMAIN, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_SUBDOMAIN_DOMAIN],
    },
    {
      name: "prefix-dot",
      line: DOCS_EMAIL_PREFIX_SPOOF,
      forbidden: [DOCS_EMAIL_PREFIX_SPOOF, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_PREFIX_SPOOF_DOMAIN],
    },
    {
      name: "prefix-hyphen",
      line: DOCS_EMAIL_PREFIX_HYPHEN,
      forbidden: [DOCS_EMAIL_PREFIX_HYPHEN, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_PREFIX_HYPHEN_DOMAIN],
    },
    {
      name: "sep-plain-at",
      line: DOCS_EMAIL_HYPHEN_TLD,
      forbidden: [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-backslash-at",
      line: DOCS_EMAIL_ENC_BACKSLASH,
      forbidden: [DOCS_EMAIL_ENC_BACKSLASH, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-percent-40",
      line: DOCS_EMAIL_ENC_PERCENT,
      forbidden: [DOCS_EMAIL_ENC_PERCENT, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-percent-40-upper",
      line: DOCS_EMAIL_ENC_PERCENT_UPPER,
      forbidden: [DOCS_EMAIL_ENC_PERCENT_UPPER, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-entity-dec",
      line: DOCS_EMAIL_ENC_DEC,
      forbidden: [DOCS_EMAIL_ENC_DEC, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-entity-hex",
      line: DOCS_EMAIL_ENC_HEX,
      forbidden: [DOCS_EMAIL_ENC_HEX, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-entity-hex-upper",
      line: DOCS_EMAIL_ENC_HEX_UPPER,
      forbidden: [DOCS_EMAIL_ENC_HEX_UPPER, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-commat",
      line: DOCS_EMAIL_ENC_COMMAT,
      forbidden: [DOCS_EMAIL_ENC_COMMAT, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "sep-commat-upper",
      line: DOCS_EMAIL_ENC_COMMAT_UPPER,
      forbidden: [DOCS_EMAIL_ENC_COMMAT_UPPER, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "cyrillic",
      line: DOCS_EMAIL_CYRILLIC,
      forbidden: [DOCS_EMAIL_CYRILLIC, DOCS_EMAIL_CYRILLIC_LOCAL, DOCS_EMAIL_CYRILLIC_DOMAIN],
    },
    {
      name: "mixed-allowed-and-disallowed",
      line: DOCS_EMAIL_MIXED_LINE,
      forbidden: [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
    {
      name: "two-disallowed-one-line",
      line: DOCS_EMAIL_DOUBLE_DISALLOWED,
      forbidden: [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
    },
  ];

  for (const tc of bypassCases) {
    const repo = makeTempRepo({
      docsFiles: { "docs/case.md": `header\n${tc.line}\n` },
    });
    try {
      const res = runCheckEmails(repo);
      assert.equal(res.status, 1, `${tc.name}: expected exit 1`);
      const lines = findingLines(res.stderr);
      assert.equal(lines.length, 1, `${tc.name}: expected 1 finding, got ${lines.length}`);
      assert.match(lines[0], /^check-docs-emails: docs\/case\.md:2: email address not in the allowlist$/);
      assertNoLeak(res.stdout + "\n" + res.stderr, tc.forbidden, tc.name);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // Glued trailing tails must NOT mask a disallowed longest valid domain prefix.
  const gluedDisallowedCases = [
    {
      name: "trail-hyphen",
      line: DOCS_EMAIL_TRAIL_HYPHEN_DISALLOWED,
      forbidden: [
        DOCS_EMAIL_TRAIL_HYPHEN_DISALLOWED,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
      ],
    },
    {
      name: "trail-dot-digit",
      line: DOCS_EMAIL_TRAIL_DOT_DIGIT_DISALLOWED,
      forbidden: [
        DOCS_EMAIL_TRAIL_DOT_DIGIT_DISALLOWED,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
      ],
    },
    {
      name: "trail-dot-year",
      line: DOCS_EMAIL_TRAIL_DOT_YEAR_DISALLOWED,
      forbidden: [
        DOCS_EMAIL_TRAIL_DOT_YEAR_DISALLOWED,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
      ],
    },
    {
      name: "trail-ellipsis",
      line: DOCS_EMAIL_TRAIL_ELLIPSIS_DISALLOWED,
      forbidden: [
        DOCS_EMAIL_TRAIL_ELLIPSIS_DISALLOWED,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
      ],
    },
    {
      name: "trail-dot-hyphen",
      line: DOCS_EMAIL_TRAIL_DOT_HYPHEN_DISALLOWED,
      forbidden: [
        DOCS_EMAIL_TRAIL_DOT_HYPHEN_DISALLOWED,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_HYPHEN_TLD_DOMAIN,
      ],
    },
    {
      name: "prefix-spoof-trail-hyphen",
      line: DOCS_EMAIL_PREFIX_SPOOF_TRAIL_HYPHEN,
      forbidden: [
        DOCS_EMAIL_PREFIX_SPOOF_TRAIL_HYPHEN,
        DOCS_EMAIL_HYPHEN_TLD_LOCAL,
        DOCS_EMAIL_PREFIX_SPOOF_DOMAIN,
      ],
    },
  ];

  for (const tc of gluedDisallowedCases) {
    const repo = makeTempRepo({
      docsFiles: { "docs/glued.md": `header\n${tc.line}\n` },
    });
    try {
      const res = runCheckEmails(repo);
      assert.equal(res.status, 1, `${tc.name}: expected exit 1`);
      const lines = findingLines(res.stderr);
      assert.equal(lines.length, 1, `${tc.name}: expected 1 finding, got ${lines.length}`);
      assert.match(lines[0], /^check-docs-emails: docs\/glued\.md:2: email address not in the allowlist$/);
      assertNoLeak(res.stdout + "\n" + res.stderr, tc.forbidden, tc.name);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // Trailing dot + invalid label / trailing hyphen on allowlisted `example.com`,
  // and non-domain model labels, must stay clean (exit 0).
  const invalidTrailRepo = makeTempRepo({
    docsFiles: {
      "docs/trail.md": [
        DOCS_EMAIL_INVALID_TRAIL,
        DOCS_EMAIL_INVALID_TRAIL_HYPHEN,
        DOCS_EMAIL_ALLOWED_TRAIL_HYPHEN,
        DOCS_EMAIL_ALLOWED_MODEL_LABEL,
      ].join("\n") + "\n",
    },
  });
  try {
    const res = runCheckEmails(invalidTrailRepo);
    assert.equal(res.status, 0, res.stderr);
  } finally {
    rmSync(invalidTrailRepo, { recursive: true, force: true });
  }
});

test("PLUG-614 E7: masked path reused across :0 and content findings; 40 findings capped at 15", () => {
  const pathRepo = makeTempRepo({
    docsFiles: {
      [`docs/sub/${DOCS_EMAIL_HYPHEN_TLD}/note.md`]: `line 1\n${DOCS_EMAIL_HYPHEN_TLD}\n`,
    },
  });
  try {
    const res = runCheckEmails(pathRepo);
    assert.equal(res.status, 1);
    const lines = findingLines(res.stderr);
    assert.deepEqual(lines, [
      "check-docs-emails: docs/sub/<name hidden>:0: email address not in the allowlist",
      "check-docs-emails: docs/sub/<name hidden>:2: email address not in the allowlist",
    ]);
    assertNoLeak(
      res.stdout + "\n" + res.stderr,
      [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
      "masked-path",
    );
  } finally {
    rmSync(pathRepo, { recursive: true, force: true });
  }

  const manyLines = Array.from({ length: 40 }, () => DOCS_EMAIL_HYPHEN_TLD).join("\n") + "\n";
  const capRepo = makeTempRepo({ docsFiles: { "docs/many.md": manyLines } });
  try {
    const res = runCheckEmails(capRepo);
    assert.equal(res.status, 1);
    assert.equal(findingLines(res.stderr).length, 15);
    assert.match(res.stderr, /^check-docs-emails: … and 25 more$/m);
    assertNoLeak(
      res.stdout + "\n" + res.stderr,
      [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
      "cap-40",
    );
  } finally {
    rmSync(capRepo, { recursive: true, force: true });
  }
});

test("PLUG-614 E8: pre-existing leak in base docs fails even when only a plugin changes", () => {
  const repo = makeTempRepo({
    docsFiles: { "docs/old.md": `legacy ${DOCS_EMAIL_HYPHEN_TLD}\n` },
  });
  const marker = join(repo, ".plugin-ran");
  try {
    git(repo, ["checkout", "-b", "plugin-only"]);
    makeFakePlugin(repo, "bb-plugin-demo", marker);
    git(repo, ["add", "plugins/bb-plugin-demo"]);
    git(repo, ["commit", "-m", "plugin change"]);

    const res = runCheckChanged(repo, "main");
    assert.equal(res.status, 1);
    assert.equal(lastNonEmptyLine(res.stderr), "check-changed-plugins: FAILED: docs-emails");
    assert.equal(existsSync(marker), false, "plugin npm test must not run");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PLUG-614 E9: missing script or node fails when docs/ exists; unknown arg exits 2", () => {
  const noScriptRepo = makeTempRepo({ withDocs: true, withEmailsScript: false });
  try {
    const res = runCheckChanged(noScriptRepo, "main");
    assert.equal(res.status, 1);
    assert.equal(lastNonEmptyLine(res.stderr), "check-changed-plugins: FAILED: docs-emails");
  } finally {
    rmSync(noScriptRepo, { recursive: true, force: true });
  }

  const noNodeRepo = makeTempRepo({ withDocs: true, withEmailsScript: true });
  const fakeBin = mkdtempSync(join(tmpdir(), "bb-plug-614-bin-"));
  try {
    for (const cmd of ["git", "bash", "grep", "sed", "sort", "cat", "dirname", "printf", "mktemp", "rm"]) {
      const which = spawnSync("which", [cmd], { encoding: "utf8" });
      if (which.status === 0 && which.stdout.trim()) {
        symlinkSync(which.stdout.trim(), join(fakeBin, cmd));
      }
    }
    const res = runCheckChanged(noNodeRepo, "main", { PATH: fakeBin });
    assert.equal(res.status, 1);
    assert.equal(lastNonEmptyLine(res.stderr), "check-changed-plugins: FAILED: docs-emails");
    assert.match(res.stderr, /node not found/i);
  } finally {
    rmSync(fakeBin, { recursive: true, force: true });
    rmSync(noNodeRepo, { recursive: true, force: true });
  }

  const argRepo = makeTempRepo({ withDocs: true, withEmailsScript: true });
  try {
    const res = runCheckEmails(argRepo, ["--unknown"]);
    assert.equal(res.status, 2);
    assert.equal(res.stderr.trim().split(/\r?\n/).length, 1);
  } finally {
    rmSync(argRepo, { recursive: true, force: true });
  }
});

test("PLUG-614 E10: repo without docs/ and without check-docs-emails.mjs preserves prior behavior", () => {
  const repo = makeTempRepo({ withDocs: false, withEmailsScript: false });
  try {
    const res = runCheckChanged(repo, "main");
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /no plugins affected/);
    assert.equal(res.stdout.includes("check-docs-emails"), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PLUG-614 E11: changing only scripts/check-docs-emails.mjs selects bb-plugin-orchestrator", () => {
  const repo = makeTempRepo({ withDocs: true, withEmailsScript: true });
  const marker = join(repo, ".orch-ran");
  try {
    makeFakePlugin(repo, "bb-plugin-orchestrator", marker);
    git(repo, ["add", "plugins/bb-plugin-orchestrator"]);
    git(repo, ["commit", "-m", "add orchestrator"]);
    git(repo, ["branch", "-f", "base-ref", "HEAD"]);

    git(repo, ["checkout", "-b", "edit-email-script"]);
    writeFileSync(
      join(repo, "scripts", "check-docs-emails.mjs"),
      `${readFileSync(join(repo, "scripts", "check-docs-emails.mjs"), "utf8")}\n// touch\n`,
    );
    git(repo, ["add", "scripts/check-docs-emails.mjs"]);
    git(repo, ["commit", "-m", "touch check-docs-emails"]);

    const res = runCheckChanged(repo, "base-ref");
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /==> bb-plugin-orchestrator/);
    assert.equal(existsSync(marker), true, "bb-plugin-orchestrator tests must run");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PLUG-614 E12: reads HEAD objects (untracked ignored, symlink target checked, binary skipped, >2MB streamed)", () => {
  const repo = makeTempRepo({ withDocs: true, withEmailsScript: true });
  try {
    // Untracked file with leak next to clean HEAD must pass.
    writeFileSync(join(repo, "docs", "untracked.md"), `${DOCS_EMAIL_HYPHEN_TLD}\n`);
    let res = runCheckEmails(repo);
    assert.equal(res.status, 0, res.stderr);
    rmSync(join(repo, "docs", "untracked.md"));

    // Binary file with NUL byte inside first 8000 bytes must be skipped.
    const binBuf = Buffer.concat([
      Buffer.from("hdr"),
      Buffer.from([0x00]),
      Buffer.from(`${DOCS_EMAIL_HYPHEN_TLD}\n`),
    ]);
    writeFileSync(join(repo, "docs", "blob.bin"), binBuf);
    git(repo, ["add", "docs/blob.bin"]);
    git(repo, ["commit", "-m", "add binary"]);
    res = runCheckEmails(repo);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /binary skipped: 1/);

    // Large file (>2.5 MB, bigger than default 1 MiB maxBuffer) with leak at the end.
    const filler = "clean line without separators 1234567890\n";
    const fillerLines = 65_000;
    const bigContent = filler.repeat(fillerLines) + `${DOCS_EMAIL_HYPHEN_TLD}\n`;
    assert.ok(Buffer.byteLength(bigContent) > 2_500_000);
    writeFileSync(join(repo, "docs", "huge.md"), bigContent);
    git(repo, ["add", "docs/huge.md"]);
    git(repo, ["commit", "-m", "add huge file"]);
    res = runCheckEmails(repo);
    assert.equal(res.status, 1);
    assert.match(
      res.stderr,
      new RegExp(`check-docs-emails: docs/huge\\.md:${fillerLines + 1}: email address not in the allowlist`),
    );
    git(repo, ["rm", "-f", "docs/huge.md"]);
    git(repo, ["commit", "-m", "remove huge file"]);

    // Symlink whose target contains a disallowed address must fail.
    symlinkSync(DOCS_EMAIL_HYPHEN_TLD, join(repo, "docs", "link-to-addr"));
    git(repo, ["add", "docs/link-to-addr"]);
    git(repo, ["commit", "-m", "add symlink"]);
    res = runCheckEmails(repo);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /check-docs-emails: docs\/link-to-addr:1: email address not in the allowlist/);
    assertNoLeak(
      res.stdout + "\n" + res.stderr,
      [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
      "symlink",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("PLUG-614 H1: failing or killed git cat-file --batch exits 2 with one stderr line", () => {
  const realGitRes = spawnSync("which", ["git"], { encoding: "utf8" });
  assert.equal(realGitRes.status, 0);
  const realGit = realGitRes.stdout.trim();

  const cases = [
    {
      name: "exit-1",
      batchBody: 'echo "stub batch failure" >&2; exit 1',
    },
    {
      name: "killed-by-signal",
      batchBody: "kill -KILL $$",
    },
  ];

  for (const tc of cases) {
    const repo = makeTempRepo({ withDocs: true, withEmailsScript: true });
    const fakeBin = mkdtempSync(join(tmpdir(), "bb-plug-614-gitstub-"));
    try {
      const stubPath = join(fakeBin, "git");
      writeFileSync(
        stubPath,
        `#!/usr/bin/env bash
if [ "$1" = "cat-file" ] && [ "$2" = "--batch" ]; then
  ${tc.batchBody}
fi
exec ${JSON.stringify(realGit)} "$@"
`,
      );
      chmodSync(stubPath, 0o755);

      const res = runCheckEmails(repo, [], {
        extraEnv: { PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
      });
      assert.equal(res.status, 2, `${tc.name}: expected exit 2, got ${res.status}`);
      const errLines = res.stderr.split(/\r?\n/).filter((l) => l.length > 0);
      assert.equal(
        errLines.length,
        1,
        `${tc.name}: expected exactly 1 stderr line, got ${errLines.length}: ${res.stderr}`,
      );
    } finally {
      rmSync(fakeBin, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("PLUG-614 H2: running from docs/ subdirectory scans the full docs/ tree", () => {
  const cleanRepo = makeTempRepo({
    docsFiles: { "docs/nested/page.md": "Clean nested doc.\n" },
  });
  try {
    const res = runCheckEmails(join(cleanRepo, "docs"), [], {
      scriptPath: "../scripts/check-docs-emails.mjs",
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /check-docs-emails: OK \(2 files, binary skipped: 0\)/);
  } finally {
    rmSync(cleanRepo, { recursive: true, force: true });
  }

  const leakRepo = makeTempRepo({
    docsFiles: { "docs/nested/page.md": `line 1\n${DOCS_EMAIL_HYPHEN_TLD}\n` },
  });
  try {
    const res = runCheckEmails(join(leakRepo, "docs"), [], {
      scriptPath: "../scripts/check-docs-emails.mjs",
    });
    assert.equal(res.status, 1, res.stderr);
    assert.deepEqual(findingLines(res.stderr), [
      "check-docs-emails: docs/nested/page.md:2: email address not in the allowlist",
    ]);
    assertNoLeak(
      res.stdout + "\n" + res.stderr,
      [DOCS_EMAIL_HYPHEN_TLD, DOCS_EMAIL_HYPHEN_TLD_LOCAL, DOCS_EMAIL_HYPHEN_TLD_DOMAIN],
      "subdir-leak",
    );
  } finally {
    rmSync(leakRepo, { recursive: true, force: true });
  }
});
