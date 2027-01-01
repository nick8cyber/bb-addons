/**
 * Git calls made by the plugin itself around a tree written by an untrusted
 * model (orchestrator §64.7 п.3, r34.96, PLUG-648, ADR-0109).
 *
 * The project's own configuration, hooks and drivers never meet that tree:
 * checkout, indexing and diffs happen in a temporary private repository that
 * borrows only the project's objects. In the project itself a closed list of
 * object, ref and configuration commands is run, nothing else.
 */
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

/** The only places Git (and what Git itself starts) is looked up in. */
export const TRUSTED_GIT_PATH = "/usr/local/bin:/usr/bin:/bin";

/** The whole environment of a trusted Git call. Nothing is inherited: no
 * process secrets, no user launch settings, no `GIT_*` overrides. */
export function trustedGitEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    PATH: TRUSTED_GIT_PATH,
    LC_ALL: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_PAGER: "cat",
    GIT_EDITOR: "false",
    ...extra,
  };
}

/** Command-line parameters win over every configuration file, included ones
 * as well, so `include`/`includeIf` need no parsing of their own. */
const TRUSTED_GIT_CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.pager=cat",
  "gc.auto=0",
  "maintenance.auto=false",
  "protocol.allow=never",
  "commit.gpgSign=false",
  "tag.gpgSign=false",
  "diff.external=",
  "submodule.recurse=false",
].flatMap((pair) => ["-c", pair]);

export interface TrustedGitResult {
  exitCode: number | null;
  stdout: Buffer;
  /** Never forwarded to a message or a log: may quote the untrusted tree. */
  stderr: string;
}

/** A trusted Git call that did not do its job. The message names the command
 * and nothing it printed. */
export class TrustedGitError extends Error {
  readonly tooLarge: boolean;
  constructor(command: string, reason: string, tooLarge = false) {
    super(`git ${command}: ${reason}`);
    this.name = "TrustedGitError";
    this.tooLarge = tooLarge;
  }
}

/** §64.7 п.3 `public-git-unsafe`: this repository cannot be used safely. */
export class PublicGitUnsafeError extends Error {
  readonly code = "public-git-unsafe" as const;
  constructor(reason: string) {
    super(`public-git-unsafe: ${reason}`);
    this.name = "PublicGitUnsafeError";
  }
}

const GIT_TIMEOUT_MS = 120_000;
const GIT_MAX_BYTES = 256 * 1024 * 1024;

export interface TrustedGitOptions {
  input?: string | Buffer;
  env?: NodeJS.ProcessEnv;
  /** Exit codes that are an answer, not a failure (0 always is). */
  allow?: readonly number[];
  maxBytes?: number;
}

async function runTrustedGit(args: readonly string[], opts: TrustedGitOptions = {}): Promise<TrustedGitResult> {
  const command = args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c" && args[i - 1] !== "-C") ?? "git";
  const maxBytes = opts.maxBytes ?? GIT_MAX_BYTES;
  return await new Promise<TrustedGitResult>((resolve, reject) => {
    const child = spawn("git", [...args], { env: opts.env ?? trustedGitEnv(), stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let problem: TrustedGitError | null = null;
    const abort = (error: TrustedGitError) => {
      problem ??= error;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => abort(new TrustedGitError(command, "timed out")), GIT_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) abort(new TrustedGitError(command, "output is too large", true));
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 64_000) stderr += chunk.toString("utf8"); });
    child.stdin.on("error", () => undefined);
    child.on("error", () => { problem ??= new TrustedGitError(command, "cannot be started"); });
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      if (problem) return reject(problem);
      if (exitCode !== 0 && !opts.allow?.includes(exitCode ?? -1)) {
        return reject(new TrustedGitError(command, `failed (${exitCode ?? "signal"})`));
      }
      resolve({ exitCode, stdout: Buffer.concat(out), stderr });
    });
    child.stdin.end(opts.input ?? "");
  });
}

export interface GitIdentity { name: string; email: string }

export const identityEnv = ({ name, email }: GitIdentity): Record<string, string> => ({
  GIT_AUTHOR_NAME: name,
  GIT_AUTHOR_EMAIL: email,
  GIT_COMMITTER_NAME: name,
  GIT_COMMITTER_EMAIL: email,
});

/** §64.7 п.3: the closed list for the project repository — objects, refs and
 * reading configuration. None of them reads a work tree or runs a driver. */
const PROJECT_COMMANDS: ReadonlySet<string> = new Set([
  "cat-file",
  "config",
  "merge-base",
  "rev-list",
  "rev-parse",
  "show-ref",
  "unpack-objects",
  "update-ref",
]);

/** `git config` as the user of this machine sees it: the author's name and
 * the project's own drivers and attribute files may live in `~/.gitconfig`. */
function userConfigEnv(): NodeJS.ProcessEnv {
  const env = trustedGitEnv({ HOME: homedir() });
  delete env.GIT_CONFIG_NOSYSTEM;
  delete env.GIT_CONFIG_GLOBAL;
  if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
  return env;
}

export async function projectGit(
  projectRoot: string,
  args: readonly [string, ...string[]],
  opts: Omit<TrustedGitOptions, "env"> & { identity?: GitIdentity } = {},
): Promise<TrustedGitResult> {
  if (!PROJECT_COMMANDS.has(args[0])) {
    throw new TrustedGitError(args[0], "is not allowed in the project repository");
  }
  const env = opts.identity ? trustedGitEnv(identityEnv(opts.identity)) : undefined;
  return await runTrustedGit([...TRUSTED_GIT_CONFIG, "-C", projectRoot, ...args], { ...opts, env });
}

/** One effective configuration value of the project, the user's files
 * included; `null` when it is not set. */
export async function projectConfigValue(
  projectRoot: string,
  key: string,
  type: "path" | null = null,
): Promise<string | null> {
  const res = await runTrustedGit(
    ["-C", projectRoot, "config", "--null", ...(type ? [`--type=${type}`] : []), "--get", key],
    { env: userConfigEnv(), allow: [1] },
  );
  return res.exitCode === 1 ? null : res.stdout.toString("utf8").replace(/\0$/, "");
}

/** Whether any key of the project's effective configuration matches. */
export async function projectConfigHas(projectRoot: string, pattern: string): Promise<boolean> {
  const res = await runTrustedGit(
    ["-C", projectRoot, "config", "--null", "--name-only", "--get-regexp", pattern],
    { env: userConfigEnv(), allow: [1] },
  );
  return res.exitCode === 0;
}

const KNOWN_EXTENSIONS: ReadonlySet<string> = new Set([
  "extensions.noop",
  "extensions.noop-v1",
  "extensions.objectformat",
  "extensions.compatobjectformat",
  "extensions.preciousobjects",
  "extensions.refstorage",
  "extensions.relativeworktrees",
  "extensions.worktreeconfig",
]);

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException)?.code === "ENOENT";

async function readable(dir: string): Promise<void> {
  if (!(await stat(dir)).isDirectory()) throw new Error("not a directory");
  await access(dir, fsConstants.R_OK | fsConstants.X_OK);
  await readdir(dir);
}

interface ProjectRepository {
  objects: string;
  objectFormat: string;
  gitPath(name: string): Promise<string>;
}

/** §64.7 п.3: refuse a repository whose objects can lie, be missing or be
 * fetched on demand. */
async function inspectProject(projectRoot: string): Promise<ProjectRepository> {
  const line = async (args: readonly [string, ...string[]]) =>
    (await projectGit(projectRoot, args)).stdout.toString("utf8").replace(/\n$/, "");
  const gitPath = (name: string) => line(["rev-parse", "--path-format=absolute", "--git-path", name]);
  try {
    // Keys of an included file count too: Git itself may ignore them there.
    const keys = await projectGit(
      projectRoot,
      ["config", "--null", "--name-only", "--get-regexp", "^(extensions\\..*|remote\\..*\\.(promisor|partialclonefilter))$"],
      { allow: [1] },
    );
    for (const key of keys.stdout.toString("utf8").split("\0").filter(Boolean)) {
      if (!KNOWN_EXTENSIONS.has(key.toLowerCase())) {
        throw new PublicGitUnsafeError(key.startsWith("remote.") ? "promisor remote" : "unknown repository extension");
      }
    }
    // Not `--git-path`: that answers with our own GIT_GRAFT_FILE.
    const common = await line(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    await stat(path.join(common, "info", "grafts")).then(
      () => { throw new PublicGitUnsafeError("info/grafts is present"); },
      (error: unknown) => { if (!isMissing(error)) throw error; },
    );
    if (await line(["rev-parse", "--is-shallow-repository"]) !== "false") {
      throw new PublicGitUnsafeError("the history is incomplete");
    }
    const objects = await gitPath("objects");
    await readable(objects);
    const alternates = await readFile(path.join(objects, "info", "alternates"), "utf8").catch((error: unknown) => {
      if (isMissing(error)) return "";
      throw error;
    });
    for (const entry of alternates.split("\n")) {
      if (entry && !entry.startsWith("#")) await readable(path.resolve(objects, entry));
    }
    if (objects.includes("\n") || objects.startsWith('"')) throw new Error("unsupported object directory name");
    return { objects, objectFormat: await line(["rev-parse", "--show-object-format"]), gitPath };
  } catch (error) {
    if (error instanceof PublicGitUnsafeError) throw error;
    throw new PublicGitUnsafeError("the repository or its objects are unavailable");
  }
}

export interface PrivateGitCopy {
  readonly projectRoot: string;
  /** Work tree of the private repository; empty until something is checked out. */
  readonly workTree: string;
  /** A temporary directory of this copy, outside the work tree. */
  readonly tempDir: string;
  readonly gitPath: (name: string) => Promise<string>;
  git(args: readonly string[], opts?: TrustedGitOptions): Promise<TrustedGitResult>;
  /** The same trusted call answering in text, trailing newline cut. */
  line(args: readonly string[], opts?: TrustedGitOptions): Promise<string>;
  /** Contents by object id, read in one call. */
  readBlobs(oids: Iterable<string>): Promise<Map<string, Buffer>>;
  close(): Promise<void>;
}

/** A private repository with its own index, refs and configuration. From the
 * project it gets the objects only; templates, hooks and drivers stay out. */
export async function openPrivateGitCopy(projectRoot: string, tempRoot = "/tmp"): Promise<PrivateGitCopy> {
  const project = await inspectProject(projectRoot);
  const root = await mkdtemp(path.join(tempRoot, "bb-public-git-"));
  const workTree = path.join(root, "tree");
  const tempDir = path.join(root, "tmp");
  const close = () => rm(root, { recursive: true, force: true });
  try {
    await mkdir(workTree);
    await mkdir(tempDir);
    await runTrustedGit([
      ...TRUSTED_GIT_CONFIG, "init", "-q", "--template=", `--object-format=${project.objectFormat}`, workTree,
    ]);
    const gitDir = path.join(workTree, ".git");
    await mkdir(path.join(gitDir, "objects", "info"), { recursive: true });
    await mkdir(path.join(gitDir, "info"), { recursive: true }); // for `info/attributes`
    await writeFile(path.join(gitDir, "objects", "info", "alternates"), `${project.objects}\n`);
  } catch (error) {
    await close();
    throw error;
  }
  const git: PrivateGitCopy["git"] = (args, opts) =>
    runTrustedGit([...TRUSTED_GIT_CONFIG, "-C", workTree, ...args], opts);
  return {
    projectRoot,
    workTree,
    tempDir,
    gitPath: project.gitPath,
    git,
    line: async (args, opts) => (await git(args, opts)).stdout.toString("utf8").replace(/\n$/, ""),
    readBlobs: async (oids) => {
      const wanted = [...new Set(oids)];
      const found = new Map<string, Buffer>();
      if (wanted.length === 0) return found;
      const { stdout } = await git(["cat-file", "--batch"], { input: `${wanted.join("\n")}\n` });
      let at = 0;
      for (const oid of wanted) {
        const end = stdout.indexOf(10, at);
        const header = end < 0 ? null : /^([0-9a-f]+) blob (\d+)$/.exec(stdout.toString("latin1", at, end));
        if (!header || header[1] !== oid) throw new TrustedGitError("cat-file", "a blob is missing");
        const size = Number(header[2]);
        found.set(oid, stdout.subarray(end + 1, end + 1 + size));
        at = end + 1 + size + 1;
      }
      return found;
    },
    close,
  };
}
