/**
 * PLUG-648 (orchestrator §64.7): a synthetic repository, one public round over
 * it and trusted call recorders. A recorder is a script outside the
 * repository; every program Git could be talked into running points at one.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { writePublicLaunchFile } from "../../src/egress-guard.js";
import { finishPublicRound, type FinishPublicRoundOptions } from "../../src/public-egress.js";
import { createDlpEngine } from "../../src/zero-leak-dlp.js";
import { createSnapshotSandbox, type SandboxHandle } from "../../src/zero-leak-sandbox.js";
import { makeTempDir } from "./temp.js";

// The real provider's settings of this machine must not reach the tests.
process.env.WEB_GEMINI_STATE_DIR = makeTempDir("pub-round-state-");

export type Files = Record<string, string | Buffer | null>;

export function writeFiles(root: string, files: Files): void {
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
}

export function makeRepo(files: Files = { "src/app.ts": "export const mode = 1;\n" }) {
  const root = makeTempDir("pub-round-");
  const dir = path.join(root, "repo");
  mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Repo Author");
  git("config", "user.email", "author@example.com");
  writeFiles(dir, files);
  git("add", "-A", "-f");
  git("commit", "-q", "-m", "initial");
  const base = git("rev-parse", "HEAD");
  return { root, dir, git, base };
}

export type Repo = ReturnType<typeof makeRepo>;

/** Executable recorders and what they have been called for so far. */
export function makeRecorder(root: string) {
  const log = path.join(root, "calls.log");
  const program = (name: string, dir = path.join(root, "recorders"), body = "") => {
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\necho ${name} >> ${log}\n${body}`);
    chmodSync(file, 0o755);
    return file;
  };
  return {
    program,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
  };
}

export interface RoundOptions extends Partial<Omit<FinishPublicRoundOptions, "handle">> {
  /** Files the model leaves in the snapshot; `null` deletes one. */
  edit?: Files;
  /** Anything else the model does there. */
  act?: (sandboxDir: string) => void;
  /** What happens in the project between the launch and the return. */
  beforeReturn?: () => void;
}

export async function publicRound(repo: Repo, opts: RoundOptions = {}) {
  const { edit, act, beforeReturn, ...finish } = opts;
  const baseSha = finish.baseSha ?? repo.base;
  const taskKey = finish.taskKey ?? "DEMO-1";
  const dlp = createDlpEngine({ knownHosts: ["testbox"] });
  const handle: SandboxHandle = await createSnapshotSandbox({
    repoRoot: repo.dir, baseSha, taskKey, dlp, baseDir: repo.root, redactFiles: { hostname: "testbox" },
  });
  const launchFilePath = await writePublicLaunchFile(handle.sandboxDir, {
    guardUrl: "http://127.0.0.1:18791", token: "b".repeat(64),
  });
  writeFiles(handle.sandboxDir, edit ?? { "src/app.ts": "export const mode = 2;\n" });
  for (const [rel, content] of Object.entries(edit ?? {})) {
    if (content === null) execFileSync("unlink", [path.join(handle.sandboxDir, rel)]);
  }
  act?.(handle.sandboxDir);
  beforeReturn?.();
  const recorded: string[] = [];
  const result = await finishPublicRound({
    handle, repoRoot: repo.dir, baseSha, taskKey, round: 1, route: "a6api-guarded", dlp, launchFilePath,
    recordSha: (sha) => void recorded.push(sha),
    ...finish,
  });
  return { result, recorded, handle, launchFilePath };
}

/** Every refusal looks the same from outside: a code, nothing created. */
export const refs = (repo: Repo): string => repo.git("for-each-ref", "--format=%(refname) %(objectname)");
