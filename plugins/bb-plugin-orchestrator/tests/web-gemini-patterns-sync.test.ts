import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { BUILTIN_QUOTA_PATTERNS } from "../src/watchdog.js";
import { BUILTIN_UNAVAILABLE_PATTERNS } from "../src/policy.js";
import {
  maskStaticReviewText,
  STATIC_REVIEW_MASK_RULES,
  STATIC_REVIEW_MAX_DIFF_BYTES,
} from "../src/public-egress.js";
import { publicReviewRangeProblem } from "../src/public-review-range.js";
import { isStaticReviewHiddenPath, loadStaticReviewProjectRules, staticReviewStateDir } from "../src/public-review-rules.js";
import {
  LEAK_HOME_PATH, LEAK_PERSONAL_EMAIL, LEAK_PRIVATE_IP, LEAK_PRIVATE_KEY, PUBLIC_EGRESS_SAMPLES as S,
  REVIEW_MASKED_CALL, SYNTHETIC_NPM_REPEATED_TOKEN, SYNTHETIC_PYPI_EXAMPLE_TOKEN, SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
} from "./fixtures/leak-samples.js";
import { makeRepo, writeFiles, type Files } from "./helpers/public-round.js";
import { makeTempDir } from "./helpers/temp.js";

function parseExportedArray(source: string, constant: string): string[] {
  const marker = `export const ${constant} = [`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${constant} export missing`);
  const bodyStart = start + marker.length;
  const end = source.indexOf("];", bodyStart);
  assert.notEqual(end, -1, `${constant} closing bracket missing`);
  const block = source.slice(bodyStart, end);
  return [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

test("web-gemini pattern copy matches builtin patterns", () => {
  const source = readFileSync(
    new URL("../../bb-plugin-provider-web-gemini/src/watchdog-patterns.mjs", import.meta.url),
    "utf8",
  );
  assert.deepEqual(
    sorted(parseExportedArray(source, "BUILTIN_QUOTA_PATTERNS")),
    sorted(BUILTIN_QUOTA_PATTERNS),
  );
  assert.deepEqual(
    sorted(parseExportedArray(source, "BUILTIN_UNAVAILABLE_PATTERNS")),
    sorted(BUILTIN_UNAVAILABLE_PATTERNS),
  );
});

// ── PLUG-648, T58 e (§64.7 п.3): the reviewer's view, one copy per plugin ──

const PROVIDER = "../../bb-plugin-provider-web-gemini/";
const provider = async (file: string) =>
  (await import(new URL(`${PROVIDER}${file}`, import.meta.url).href)) as Record<string, any>;

test("T58 e: mask rules equal the provider's tables", async () => {
  const tools = await provider("src/web-tools.mjs");
  const table = (rules: readonly (readonly [string, RegExp])[]) => rules.map(([type, re]) => [type, re.source, re.flags]);
  const expected = [
    ...table(tools.SECRET_RULES),
    ["email", tools.PERSONAL_EMAIL_RE.source, tools.PERSONAL_EMAIL_RE.flags],
    ...table(tools.MACHINE_RULES),
    ...table(tools.BB_ID_RULES),
  ];
  const own = STATIC_REVIEW_MASK_RULES.map(({ type, re }) => [type, re.source, re.flags]);
  assert.deepEqual(own.slice(0, expected.length), expected);
  assert.deepEqual(own.slice(expected.length).map(([type]) => type), ["credentials", "bb-thread-id", "task-key"]);
});

test("T58 e: masked text equals the provider's byte for byte", async () => {
  const { loadSettings } = await provider("src/inner-context.mjs");
  const dir = makeTempDir("pub-round-mask-");
  writeFileSync(path.join(dir, "inner-agent.json"), JSON.stringify({ context: { maskPatterns: { demo: [
    { type: "word", pattern: "hidden\\w*" }, { type: "PLUG-7".toLowerCase(), pattern: "(?<=<)x*" }, { type: "мета", pattern: "скрыто" },
  ] } } }));
  const samples = [
    "", "plain text\n", REVIEW_MASKED_CALL, `PrivateKey\n =\n  next`, `${LEAK_PRIVATE_KEY}\nbody\n-----END\nafter`, LEAK_PRIVATE_KEY,
    S.apiKey, S.githubToken, SYNTHETIC_NPM_REPEATED_TOKEN, SYNTHETIC_PYPI_EXAMPLE_TOKEN, SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
    LEAK_PERSONAL_EMAIL, `${LEAK_HOME_PATH} /opt/tool ${LEAK_PRIVATE_IP}`, `${S.threadId} ${S.threadId.toUpperCase()} ${S.projectId} ${S.envId}`,
    `${S.serverUrl}/x`, "https://user:word@example.com/a ftp://u@h", "PLUG-1 UTF-8 GPT-5 SHA-256 X-1 AB-12 charset AB-12",
    "hidden hiddenWord <xx <", "скрыто [скрыто: x]", `эмодзи \u{1F469} ${S.apiKey} хвост`,
  ];
  samples.push(samples.join("\n"), samples.join(" "));
  for (const projectId of ["demo", "other"]) {
    const { mask } = loadSettings(dir, projectId);
    const rules = await loadStaticReviewProjectRules(projectId, dir);
    for (const sample of samples) {
      assert.equal(maskStaticReviewText(sample, rules).text, mask(sample), `${projectId}: ${sample.slice(0, 40)}`);
    }
  }
});

test("T58 e: the limit leaves 100 000 bytes of the smaller provider package", () => {
  const read = (file: string) => readFileSync(new URL(`${PROVIDER}${file}`, import.meta.url), "utf8");
  const number = (source: string, re: RegExp) => {
    const match = re.exec(source);
    assert.ok(match, String(re));
    return Number(match[1]!.replaceAll("_", ""));
  };
  const server = read("acp-server.mjs");
  const studio = number(server, /studioTaskBudget = \(\) => Math\.max\(0, studioMs\("MAX_INLINE_CHARS", ([\d_]+)\) - 100_000\)/) - 100_000;
  const gemini = number(read("src/inner-context.mjs"), /const DEFAULT_TOTAL = ([\d_]+);/);
  assert.equal(STATIC_REVIEW_MAX_DIFF_BYTES, Math.min(studio, gemini) - 100_000);
});

test("T58 e: whatever collectDiff leaves out, the return refuses", async () => {
  const { collectDiff } = await provider("src/review-git.mjs");
  const hidden = [
    "Cargo.lock", "a/package-lock.json", "pnpm-lock.yaml", "bun.lockb", "npm-shrinkwrap.json", "go.sum", "dist/a.js", "a/DIST/b.js",
    "node_modules/x/a.js", ".env", ".env.example", "conf/.envrc", "a.pem", "b.KEY", "secrets/a.md", "a/Secrets/b", "id_rsa", "id_any/a.ts",
    "x.pem*", "[.]env", "id_[a-z]*", "s*crets/a", "ab:secrets",
  ];
  const plain = [
    "src/a.ts", "docs/id.md", "src/secrets.ts", "a/[slug].tsx", "src/lock.ts", "distant.ts", "environment", "key.ts", "a b.ts", "путь/файл.md",
  ];
  const files: Files = Object.fromEntries([...hidden, ...plain].map((file) => [file, "text\n"]));
  const repo = makeRepo({ "keep.txt": "keep\n" });
  writeFiles(repo.dir, files);
  symlinkSync("keep.txt", path.join(repo.dir, "link"));
  mkdirSync(path.join(repo.dir, "bin"));
  writeFileSync(path.join(repo.dir, "bin", "nul"), "a\0b\n");
  writeFileSync(path.join(repo.dir, "bin", "latin"), Buffer.from([0x61, 0xff, 0x0a]));
  repo.git("add", "-A", "-f");
  repo.git("update-index", "--add", "--cacheinfo", `160000,${repo.base},module`);
  repo.git("commit", "-q", "-m", "all kinds");
  const sha = repo.git("rev-parse", "HEAD");
  const all = repo.git("-c", "core.quotePath=false", "diff-tree", "-r", "-z", "--name-only", repo.base, sha).split("\0").filter(Boolean);

  const [{ patch }] = await collectDiff(repo.dir, { base: repo.base, sha }, 25_000_000, new AbortController().signal);
  const shown = all.filter((file) => {
    const quoted = repo.git("diff", "--no-renames", repo.base, sha, "--", `:(top,literal)${file}`).split("\n")[0]!;
    return (patch as string).includes(`${quoted}\n`) && !(patch as string).includes(`${quoted}\nBinary`);
  });
  // Each file on its own: the commit holds it alone over the same base.
  const accepted: string[] = [];
  for (const file of all) {
    repo.git("read-tree", repo.base);
    const [mode, , oid] = repo.git("ls-tree", sha, "--", `:(literal)${file}`).split(/\s/);
    repo.git("update-index", "--add", "--cacheinfo", `${mode},${oid},${file}`);
    const alone = repo.git("commit-tree", repo.git("write-tree"), "-p", repo.base, "-m", "one");
    if (await publicReviewRangeProblem({ repoRoot: repo.dir, base: repo.base, head: alone, projectId: null }) === null) accepted.push(file);
  }
  assert.deepEqual(accepted.sort(), shown.sort());
  assert.deepEqual(accepted, [...plain].sort());
  assert.deepEqual(hidden.filter((file) => !isStaticReviewHiddenPath(file)), []);
});

test("T58 e: the provider's settings are looked for in its own order", () => {
  const home = makeTempDir("pub-round-home-");
  const dir = (name: string) => path.join(home, ".bb", "plugins", name);
  assert.equal(staticReviewStateDir({}, home), dir("provider-web-gemini"));
  mkdirSync(dir("provider-argon"), { recursive: true });
  assert.equal(staticReviewStateDir({}, home), dir("provider-argon"));
  mkdirSync(dir("provider-web-gemini"));
  assert.equal(staticReviewStateDir({}, home), dir("provider-web-gemini"));
  assert.equal(staticReviewStateDir({ ARGON_STATE_DIR: "/b" }, home), "/b");
  assert.equal(staticReviewStateDir({ WEB_GEMINI_STATE_DIR: "/a", ARGON_STATE_DIR: "/b" }, home), "/a");
});
