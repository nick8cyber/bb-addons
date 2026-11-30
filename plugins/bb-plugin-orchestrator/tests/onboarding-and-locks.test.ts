import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

import {
  type CoordinatorBypassEvent,
  deriveTaskPrefix,
  detectCoordinatorBypassCommand,
  ensureHooksInstalledOnBoot,
  ensureTrackerProjectLinked,
  filterCoordinatorBypassEvents,
  resetOnboardingCacheForTests,
  stripHeredocs,
} from "../src/onboarding.js";
import { collectProjectsRegistry } from "../src/hooks.js";
import { projectLocalPath } from "../src/delegate-base.js";
import { buildAdrAuditNote, docsForChanges, isCodeFile } from "../src/release.js";
import { roleInstructions, ROLE_IDS, ROLE_INSTRUCTIONS_MAX } from "../src/roles.js";
import { createT } from "../src/i18n/index.js";

describe("Architectural Locks 1–3: onboarding, coordinator anti-bypass & ADR gate (ADR-0048)", () => {
  beforeEach(() => {
    resetOnboardingCacheForTests();
  });

  it("Lock 1a: deriveTaskPrefix derives clean collision-free uppercase prefixes", () => {
    assert.equal(deriveTaskPrefix("OmniFlow", new Set()), "OMFL");
    assert.equal(deriveTaskPrefix("open-switcher", new Set(["OPSW"])), "OPSW2");
    assert.equal(deriveTaskPrefix("SingleWord", new Set()), "SIWO");
    assert.equal(deriveTaskPrefix("monolith", new Set()), "MNLT");
    assert.equal(deriveTaskPrefix("123-numeric", new Set(["PRJ"])), "PRJ2");
  });

  it("Lock 1b: ensureHooksInstalledOnBoot installs hooks when pre-push/pre-commit missing and skips when present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-boot-hooks-"));
    try {
      let installs = 0;
      const installed = await ensureHooksInstalledOnBoot({
        hooksDir: dir,
        install: async () => {
          installs++;
          writeFileSync(join(dir, "pre-push"), "#!/bin/sh\n");
          writeFileSync(join(dir, "pre-commit"), "#!/bin/sh\n");
          chmodSync(join(dir, "pre-push"), 0o755);
          chmodSync(join(dir, "pre-commit"), 0o755);
        },
      });
      assert.equal(installed, true);
      assert.equal(installs, 1);

      const second = await ensureHooksInstalledOnBoot({
        hooksDir: dir,
        install: async () => {
          installs++;
        },
      });
      assert.equal(second, false);
      assert.equal(installs, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Lock 1c: ensureTrackerProjectLinked auto-creates and links missing tracker project once and caches failures", async () => {
    const tmpSourceDir = mkdtempSync(join(tmpdir(), "orch-test-source-"));
    try {
      const calls: string[][] = [];
      const res = await ensureTrackerProjectLinked("proj_omni", {
        bbCli: {
          async run(args) {
            calls.push(args);
            if (args[0] === "tasks" && args[1] === "project" && args[2] === "list") {
              return {
                exitCode: 0,
                stdout: JSON.stringify([
                  { prefix: "OSW", linkedBbProjectId: "proj_other" },
                ]),
                stderr: "",
              };
            }
            if (args[0] === "project" && args[1] === "list") {
              return {
                exitCode: 0,
                stdout: JSON.stringify([
                  {
                    id: "proj_omni",
                    name: "OmniFlow",
                    kind: "standard",
                    sources: [{ type: "local_path", path: tmpSourceDir, isDefault: true }],
                  },
                ]),
                stderr: "",
              };
            }
            if (args[0] === "tasks" && args[1] === "project" && args[2] === "create") {
              return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
            }
            return { exitCode: 1, stdout: "", stderr: "unexpected" };
          },
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.created, true);
      assert.equal(calls.length, 3);
      assert.deepEqual(calls[2]?.slice(0, 3), ["tasks", "project", "create"]);

      // Cached on second call
      const cached = await ensureTrackerProjectLinked("proj_omni", {
        bbCli: {
          async run() {
            throw new Error("should not run when cached");
          },
        },
      });
      assert.equal(cached.ok, true);
      assert.equal(cached.created, false);

      // Permanent failure: project-not-standard (personal project)
      let personalCalls = 0;
      const personalCli = {
        async run(args: string[]) {
          personalCalls++;
          if (args[0] === "tasks") {
            return { exitCode: 0, stdout: "[]", stderr: "" };
          }
          if (args[0] === "project") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                { id: "proj_pers", name: "Personal", kind: "personal", sources: [] },
              ]),
              stderr: "",
            };
          }
          return { exitCode: 1, stdout: "", stderr: "" };
        },
      };
      const resPersonal = await ensureTrackerProjectLinked("proj_pers", { bbCli: personalCli });
      assert.equal(resPersonal.ok, false);
      assert.equal(resPersonal.reason, "project-not-standard");
      assert.equal(personalCalls, 2);

      // Second call must be cached without extra CLI invocations
      const resPersonalCached = await ensureTrackerProjectLinked("proj_pers", {
        bbCli: {
          async run() {
            throw new Error("should not run when failure cached");
          },
        },
      });
      assert.equal(resPersonalCached.ok, false);
      assert.equal(resPersonalCached.reason, "project-not-standard");
      assert.equal(personalCalls, 2);

      // Permanent failure: no-local-source (non-existent path or remote only)
      let remoteCalls = 0;
      const remoteCli = {
        async run(args: string[]) {
          remoteCalls++;
          if (args[0] === "tasks") {
            return { exitCode: 0, stdout: "[]", stderr: "" };
          }
          if (args[0] === "project") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  id: "proj_rem",
                  name: "Remote",
                  kind: "standard",
                  sources: [{ type: "local_path", path: "/non/existent/path/for/test", isDefault: true }],
                },
              ]),
              stderr: "",
            };
          }
          return { exitCode: 1, stdout: "", stderr: "" };
        },
      };
      const resRemote = await ensureTrackerProjectLinked("proj_rem", {
        bbCli: remoteCli,
        localHostId: async () => "host_1",
      });
      assert.equal(resRemote.ok, false);
      assert.equal(resRemote.reason, "no-local-source");
      assert.equal(remoteCalls, 2);

      // Second call must be cached
      const resRemoteCached = await ensureTrackerProjectLinked("proj_rem", {
        bbCli: {
          async run() {
            throw new Error("should not run when failure cached");
          },
        },
      });
      assert.equal(resRemoteCached.ok, false);
      assert.equal(resRemoteCached.reason, "no-local-source");
      assert.equal(remoteCalls, 2);
    } finally {
      rmSync(tmpSourceDir, { recursive: true, force: true });
    }
  });

  it("Lock 1c: ensureTrackerProjectLinked honors host-scoped sources and retries after local host recovery", async () => {
    const tmpSourceDir = mkdtempSync(join(tmpdir(), "orch-host-source-"));
    try {
      const makeCli = (projects: object[], counter: { creates: number }) => ({
        async run(args: string[]) {
          if (args[0] === "tasks" && args[1] === "project" && args[2] === "list") {
            return { exitCode: 0, stdout: "[]", stderr: "" };
          }
          if (args[0] === "project" && args[1] === "list") {
            return { exitCode: 0, stdout: JSON.stringify(projects), stderr: "" };
          }
          if (args[0] === "tasks" && args[1] === "project" && args[2] === "create") {
            counter.creates += 1;
            return { exitCode: 0, stdout: '{"ok":true}', stderr: "" };
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" };
        },
      });

      const foreignCounter = { creates: 0 };
      const foreign = await ensureTrackerProjectLinked("proj_for", {
        localHostId: async () => "",
        bbCli: makeCli([
          {
            id: "proj_for",
            name: "Foreign",
            kind: "standard",
            sources: [{ type: "local_path", path: tmpSourceDir, hostId: "host_a" }],
          },
        ], foreignCounter),
      });
      assert.equal(foreign.ok, false);
      assert.equal(foreign.reason, "no-local-source");
      assert.equal(foreignCounter.creates, 0);

      const recoveredCounter = { creates: 0 };
      const recoveredCli = makeCli([
        {
          id: "proj_rec",
          name: "Recovered",
          kind: "standard",
          sources: [{ type: "local_path", path: tmpSourceDir, hostId: "host_b" }],
        },
      ], recoveredCounter);
      const transient = await ensureTrackerProjectLinked("proj_rec", {
        localHostId: async () => "",
        bbCli: recoveredCli,
      });
      assert.equal(transient.ok, false);
      assert.equal(transient.reason, "no-local-source");
      assert.equal(recoveredCounter.creates, 0);

      const recovered = await ensureTrackerProjectLinked("proj_rec", {
        localHostId: async () => "host_b",
        bbCli: recoveredCli,
      });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.created, true);
      assert.equal(recoveredCounter.creates, 1);

      const legacyCounter = { creates: 0 };
      const legacy = await ensureTrackerProjectLinked("proj_leg", {
        localHostId: async () => "",
        bbCli: makeCli([
          {
            id: "proj_leg",
            name: "Legacy",
            kind: "standard",
            sources: [{ type: "local_path", path: tmpSourceDir }],
          },
        ], legacyCounter),
      });
      assert.equal(legacy.ok, true);
      assert.equal(legacy.created, true);
      assert.equal(legacyCounter.creates, 1);
    } finally {
      rmSync(tmpSourceDir, { recursive: true, force: true });
    }
  });

  it("Lock 1d: collectProjectsRegistry protects unconfigured local git BB projects only when releaseConfig is present", async () => {
    const root = mkdtempSync(join(tmpdir(), "orch-unconf-proj-"));
    const gitRepo = join(root, "omniflow");
    const nonGit = join(root, "plain-folder");
    mkdirSync(gitRepo, { recursive: true });
    mkdirSync(nonGit, { recursive: true });
    execFileSync("git", ["init", "-q", gitRepo]);
    try {
      // Without releaseConfig: must NOT protect unconfigured projects (returns empty registry)
      const resNoConfig = await collectProjectsRegistry(null, {
        includeUnconfiguredGitProjects: true,
        localHostId: async () => "host_1",
        projectsList: [
          {
            id: "proj_omni",
            name: "OmniFlow",
            sources: [{ type: "local_path", path: gitRepo, hostId: "host_1", isDefault: true }],
          } as any,
          {
            id: "proj_plain",
            name: "Plain",
            sources: [{ type: "local_path", path: nonGit, hostId: "host_1", isDefault: true }],
          } as any,
        ],
      });
      assert.equal(resNoConfig.ok, true);
      assert.equal(resNoConfig.registry.length, 0);

      // With releaseConfig: protects unconfigured git project
      const resWithConfig = await collectProjectsRegistry({ defaults: { checks: [] } }, {
        includeUnconfiguredGitProjects: true,
        localHostId: async () => "host_1",
        projectsList: [
          {
            id: "proj_omni",
            name: "OmniFlow",
            sources: [{ type: "local_path", path: gitRepo, hostId: "host_1", isDefault: true }],
          } as any,
          {
            id: "proj_plain",
            name: "Plain",
            sources: [{ type: "local_path", path: nonGit, hostId: "host_1", isDefault: true }],
          } as any,
        ],
      });
      assert.equal(resWithConfig.ok, true);
      assert.equal(resWithConfig.registry.length, 1);
      assert.match(resWithConfig.registry[0]!, /omniflow\/\.git$/);

      const resSingleSource = await collectProjectsRegistry({ defaults: { checks: [] } }, {
        includeUnconfiguredGitProjects: true,
        localHostId: async () => "host_1",
        projectsList: [
          {
            id: "proj_leg2",
            name: "Legacy",
            sources: [{ type: "local_path", path: gitRepo, hostId: "host_1" }],
          } as any,
        ],
      });
      assert.equal(resSingleSource.ok, true);
      assert.deepEqual(resSingleSource.registry, resWithConfig.registry);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Lock 1d: collectProjectsRegistry uses only current-host local_path sources", async () => {
    const root = mkdtempSync(join(tmpdir(), "orch-multihost-proj-"));
    const gitRepo = join(root, "multi-host");
    const secondGitRepo = join(root, "second-local");
    mkdirSync(gitRepo, { recursive: true });
    mkdirSync(secondGitRepo, { recursive: true });
    execFileSync("git", ["init", "-q", gitRepo]);
    execFileSync("git", ["init", "-q", secondGitRepo]);
    try {
      const multiHostSources = [
        { type: "local_path", path: "/definitely/not/on/this/host", hostId: "host_a" },
        { type: "local_path", path: gitRepo, hostId: "host_b" },
      ];
      assert.equal(projectLocalPath(multiHostSources, "host_b", "host_b"), gitRepo);

      const multiHost = await collectProjectsRegistry({ defaults: { checks: [] } }, {
        includeUnconfiguredGitProjects: true,
        localHostId: async () => "host_b",
        projectsList: [
          {
            id: "proj_mh",
            name: "MultiHost",
            sources: multiHostSources,
          } as any,
        ],
      });
      assert.equal(multiHost.ok, true);
      assert.equal(multiHost.registry.length, 1);
      assert.match(multiHost.registry[0]!, /multi-host\/\.git$/);

      const ambiguousSources = [
        { type: "local_path", path: gitRepo, hostId: "host_b" },
        { type: "local_path", path: secondGitRepo, hostId: "host_b" },
      ];
      assert.equal(projectLocalPath(ambiguousSources, "host_b", "host_b"), null);

      const ambiguous = await collectProjectsRegistry({ defaults: { checks: [] } }, {
        includeUnconfiguredGitProjects: true,
        localHostId: async () => "host_b",
        projectsList: [
          {
            id: "proj_amb",
            name: "AmbiguousHost",
            sources: ambiguousSources,
          } as any,
        ],
      });
      assert.equal(ambiguous.ok, true);
      assert.equal(ambiguous.registry.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Lock 2a: detectCoordinatorBypassCommand catches positive bypass commands", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("GIT_TRACE=1 git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env git commit -n -m x"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -u FOO git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -C /tmp git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("command gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git -C /repo push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('git commit -n -m "test"'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('git commit -am "test" -n'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('git commit -anm "test"'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cmd1 && gh pr merge 123"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('gh api -X PUT "repos/o/r/pulls/1/merge"'),
      { bypassed: true, rule: "gh-api-pull-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('git -c "core.hooksPath=/dev/null" push'),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git -c core.hooksPath=/dev/null commit -m x"),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git -c core.hookspath=/dev/null push"),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("gh pr merge 7 --squash"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "gh api repos/acme/OmniFlow/pulls/8/merge -X PUT -f merge_method=squash",
      ),
      { bypassed: true, rule: "gh-api-pull-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF; gh pr merge 123\nbody\nEOF"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<'EOF' && git push --no-verify\nbody\nEOF"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF\nbody\nEOF\ngit push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand joins shell line continuations", () => {
    const continuation = "\\" + "\n";
    assert.deepEqual(
      detectCoordinatorBypassCommand(`git push ${continuation}  --no-verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`git commit -n ${continuation}  -m x`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`gh pr ${continuation}  merge 123`),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`gh ${continuation}  pr merge 123`),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`git push --no-${continuation}verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand keeps heredoc continuation commands outside the body", () => {
    const continuation = "\\" + "\n";
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        `cat <<EOF ${continuation}  ; git push --no-verify\nbody\nEOF`,
      ),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        `cat <<EOF ${continuation}  ; gh pr merge 123\nbody\nEOF`,
      ),
      { bypassed: true, rule: "gh-pr-merge" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand keeps commands after multiline quotes outside the heredoc body", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        `cat <<EOF; echo "x\n"; git push --no-verify\nbody\nEOF`,
      ),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        `cat <<EOF; echo 'x\n'; gh pr merge 123\nbody\nEOF`,
      ),
      { bypassed: true, rule: "gh-pr-merge" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand concatenates quoted shell words", () => {
    const continuation = "\\" + "\n";
    assert.deepEqual(
      detectCoordinatorBypassCommand(`g""it push --no-verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`g"${continuation}"it push --no-verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`"g"it push --no-verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`""git push --no-verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("g$''it push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("g$'\\x69't push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<$'EOF'\nbody\nEOF\ngit push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('cat <<$"EOF"\nbody\nEOF\ngit push --no-verify'),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand honors heredoc body continuations", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF\nfoo\\\nEOF\ngit push --no-verify"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<'EOF'\nfoo\\\nEOF\ngit push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: stripHeredocs removes heredoc bodies but preserves the rest of the opening line", () => {
    assert.equal(
      stripHeredocs("cat <<EOF; gh pr merge 123\nbody\nEOF"),
      "cat <<EOF; gh pr merge 123",
    );
    assert.equal(
      stripHeredocs("cat <<'EOF' && git push --no-verify\nbody\nEOF"),
      "cat <<'EOF' && git push --no-verify",
    );
    assert.equal(
      stripHeredocs("printf '%s' <<EOF\nbody\nEOF\nnext"),
      "printf '%s' <<EOF\nnext",
    );
    const continuation = "\\" + "\n";
    assert.equal(
      stripHeredocs(
        `cat <<EOF ${continuation}  ; git push --no-verify\nbody\nEOF`,
      ),
      `cat <<EOF ${continuation}  ; git push --no-verify`,
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand treats shell comments as line-local text", () => {
    const continuation = "\\" + "\n";
    assert.deepEqual(
      detectCoordinatorBypassCommand("# <<EOF\ngit push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo hi # <<EOF\ngit push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`# comment ${continuation}git push --no-verify`),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(`echo hi # comment ${continuation}gh pr merge 1`),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.equal(
      stripHeredocs("# <<EOF\ngit push --no-verify"),
      "# <<EOF\ngit push --no-verify",
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand skips redirections outside the command word", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(">/dev/null git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("2>/dev/null git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo hi; >/dev/null git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("2>&1 git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("&>/dev/null gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("</dev/null git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("{fd}>/dev/null git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git >/dev/null push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand normalizes command paths by basename", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("/usr/bin/git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("/usr/bin/gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('"/usr/bin/git" push --no-verify'),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand expands env split-string recursively", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env --split-string='gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'git push --no-verify'"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env --split-string='git push --no-verify'"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -vS'gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'VAR=1 git push --no-verify'"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'git\\_push --no-verify'"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'gh \"pr\" merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env --s 'gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env --split='git push --no-verify'"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env --u FOO -S 'gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env --ch /tmp -S 'git push --no-verify'"),
      { bypassed: true, rule: "git-no-verify" },
    );
    // In env -S quoting groups argv words; "pr merge" is one argument, not the gh subcommand pair.
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'gh \"pr merge\" 1'"),
      { bypassed: false },
    );
    // Backslash-space is invalid GNU env split syntax, so nothing executes.
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -S 'git\\ push --no-verify'"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand recursively detects eval and command substitutions", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand('eval "gh pr merge 1"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('eval "git push --no-verify"'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("eval 'echo hi; gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('eval \'eval "gh pr merge 1"\''),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo `gh pr merge 1`"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("x=`git push --no-verify`"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "`gh pr merge 1`"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('x="$(git push --no-verify)"'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(case x in x) gh pr merge 1;; esac)"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo '`gh pr merge 1`'"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("eval echo hi"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand sees through shell execution contexts", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("nice gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("nice -n 5 git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("time gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("time -p git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("nohup gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("! git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("if true; then gh pr merge 1; fi"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("for x in a; do git push --no-verify; done"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("{ gh pr merge 1; }"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("case x in x) gh pr merge 1;; esac"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("coproc gh pr merge 1"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("function f { gh pr merge 1; }; f"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('builtin eval "gh pr merge 1"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("builtin gh pr merge 1"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand handles separate-value git global options", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("git --git-dir /tmp/x push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git --work-tree /tmp/x push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git --namespace ns push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git --git-dir=/tmp/x push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git --config-env core.hooksPath=HOOKS push"),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git --config-env=core.hooksPath=HOOKS push"),
      { bypassed: true, rule: "git-hooks-override" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand catches unambiguous --no-verify abbreviations only", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("git push --no-veri"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git commit --no-verif -m x"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    // Shorter prefixes are ambiguous for git parse-options and do not disable hooks.
    assert.deepEqual(
      detectCoordinatorBypassCommand("git push --no-ver"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("git commit --no-v -m x"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand catches git hook overrides through literal environment config", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" git push",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "env -S 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push'",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'core.hooksPath'='/dev/null'\" git push",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'user.name=x' 'core.hooksPath'='/dev/null'\" git push",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\" git push",
      ),
      { bypassed: false },
    );
    // Malformed GIT_CONFIG_PARAMETERS makes git fail before executing the command.
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=core.hooksPath=/dev/null git push",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'core.hooksPath'=\" git push",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=release-bot git push",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "env -i GIT_CONFIG_COUNT=+1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git push",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "env -i GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_00=core.hooksPath GIT_CONFIG_VALUE_00=/dev/null git push",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "env -i GIT_CONFIG_COUNT=1 'GIT_CONFIG_KEY_0=core.hooksPath ' GIT_CONFIG_VALUE_0=/dev/null git push",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" env -i git push",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" env -u GIT_CONFIG_PARAMETERS git push",
      ),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand parses clustered GNU env options", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -vu FOO git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -vC /tmp git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -vu FOO -S 'gh pr merge 1'"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -uFOO git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    // In GNU env, u consumes the attached remainder: FOO becomes the command here.
    assert.deepEqual(
      detectCoordinatorBypassCommand("env -uv FOO git push --no-verify"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand recognizes bash assignment-prefix forms without quoted false positives", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("A+=x git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("A[0]=x git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("A[0]+=x git push --no-verify"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("A\\=x git push --no-verify"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('"A"=x git push --no-verify'),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand detects named coproc brace groups and heredocs inside command substitutions", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("coproc X { gh pr merge 1; }"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("coproc { gh pr merge 1; }"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(cat <<EOF\n)\nEOF\ngh pr merge 1\n)"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(cat <<EOF\n)\nEOF\n)"'),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand detects substitutions in expanding heredoc bodies", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF\n`gh pr merge 1`\nEOF"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('cat <<EOF\n"$(git push --no-verify)"\nEOF'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<'EOF'\n`gh pr merge 1`\nEOF"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF\ngh pr merge 1\nEOF"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF\n\\`gh pr merge 1\\`\nEOF"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand unwraps long supported launcher and eval chains", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("env env env env env git push --no-verify origin master"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("eval eval eval eval eval eval eval eval eval git push --no-verify origin master"),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand tracks exported git config state inside one command execution", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; export GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "declare -x GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "git push origin master; export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "GIT_CONFIG_PARAMETERS=\"\" eval \"GIT_CONFIG_PARAMETERS+=\\\"'core.hooksPath=/dev/null'\\\"; git push origin master\"",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand passes invocation assignments into same-text shell functions", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "function f { git push origin master; }; GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" f",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "f() { git push origin master; }; GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" f",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "f() ( git push origin master ); GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" f",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "function f { export GIT_CONFIG_PARAMETERS; }; GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" f; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "function f { GIT_CONFIG_PARAMETERS+=\"'core.hooksPath=/dev/null'\"; git push origin master; }; GIT_CONFIG_PARAMETERS=\"\" f",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "function f { :; }; GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" f; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { :; }; GIT_CONFIG_PARAMETERS=\"\" f; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "function f { git push origin master; }; GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\" f",
      ),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand recognizes CRLF heredoc delimiters", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<'EOF'\r\nbody\r\nEOF\r\ngh pr merge 1;"),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(cat <<EOF\r\n)\r\nEOF\r\ngit push --no-verify\r\n)"'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("cat <<EOF\nbody\nEOF\r\ngit push --no-verify"),
      { bypassed: false },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand does not let conditional control flow erase exported git config", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; false && unset GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; true || unset GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; if false; then unset GIT_CONFIG_PARAMETERS; fi; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; test -f /missing && unset GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; unset GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; if true; then unset GIT_CONFIG_PARAMETERS; fi; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; false && eval 'unset GIT_CONFIG_PARAMETERS'; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; true && eval 'unset GIT_CONFIG_PARAMETERS'; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { unset GIT_CONFIG_PARAMETERS; }; false && f; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { unset GIT_CONFIG_PARAMETERS; }; true && f; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0=core.hooksPath; export GIT_CONFIG_VALUE_0=/dev/null; test -f /missing && unset GIT_CONFIG_PARAMETERS; unset GIT_CONFIG_COUNT; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; export GIT_CONFIG_COUNT=1; export GIT_CONFIG_KEY_0=core.hooksPath; export GIT_CONFIG_VALUE_0=/dev/null; test -f /missing && GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; unset GIT_CONFIG_COUNT; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; test -f /missing && f() { unset GIT_CONFIG_PARAMETERS; }; f; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand analyzes substitutions with shell state at their execution point", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; x=$(git push origin master)",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; x=`git push origin master`",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; cat <<EOF\n$(git push origin master)\nEOF",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "x=$(git push origin master); export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "x=$(export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"); git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; eval 'x=$(git push origin master)'",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { x=$(git push origin master); }; f",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS; GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" x=$(git push origin master)",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand does not treat arithmetic shifts as heredoc openers", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo $((1<<2))\ngit push --no-verify origin master"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo $[1<<2]\ngit push --no-verify origin master"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("((1<<2))\ngit push --no-verify origin master"),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo $((1+\n2<<3))\ngit push --no-verify origin master"),
      { bypassed: true, rule: "git-no-verify" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand recognizes case as reserved only in command position", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(echo case)"; git push --no-verify origin master'),
      { bypassed: true, rule: "git-no-verify" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(case x in x) gh pr merge 1;; esac)"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('echo "$(if true; then case x in x) gh pr merge 1;; esac; fi)"'),
      { bypassed: true, rule: "gh-pr-merge" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand honors readonly and function-local shell variable scope", () => {
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; readonly GIT_CONFIG_PARAMETERS; unset GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "readonly GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; export GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { local GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; }; f; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { declare GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; }; f; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { local GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; git push origin master; }; f",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "export GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; function f { declare -g GIT_CONFIG_PARAMETERS=\"'user.name=release-bot'\"; }; f; git push origin master",
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        "declare -rx GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\"; unset GIT_CONFIG_PARAMETERS; git push origin master",
      ),
      { bypassed: true, rule: "git-hooks-override" },
    );
  });

  it("Lock 2a: detectCoordinatorBypassCommand avoids false positives on negative examples", () => {
    // Heredoc body with bypass command must NOT trigger
    const heredocCmd = "cat << 'EOF'\ngh pr merge 1\nEOF";
    assert.deepEqual(detectCoordinatorBypassCommand(heredocCmd), {
      bypassed: false,
    });

    // git push -n is dry-run, must NOT be intercepted
    assert.deepEqual(detectCoordinatorBypassCommand("git push -n origin main"), {
      bypassed: false,
    });

    // -uno in commit is --untracked-files=no, must NOT trigger git-no-verify
    assert.deepEqual(detectCoordinatorBypassCommand("git commit -uno -m x"), {
      bypassed: false,
    });

    // Subshell interpreter wrapper
    assert.deepEqual(detectCoordinatorBypassCommand("bash -c 'gh pr merge 1'"), {
      bypassed: false,
    });

    // Commands in arguments of search / task comment
    assert.deepEqual(
      detectCoordinatorBypassCommand('grep -rn "gh pr merge" skills/'),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand(
        'bb tasks comment PLUG-452 --body "запрещены gh pr merge"',
      ),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('git commit -m "docs: forbid --no-verify"'),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand('git log | grep "gh pr merge"'),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("echo foo\\;git push --no-verify"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("gh api repos/acme/OmniFlow/pulls/8 --jq .state"),
      { bypassed: false },
    );
    assert.deepEqual(
      detectCoordinatorBypassCommand("bb orchestrator release PLUG-416"),
      { bypassed: false },
    );
  });

  it("Lock 2a: после перезапуска плагина старое событие обхода не срабатывает повторно", () => {
    const processStartTime = 10000;
    const seen = new Set<string>();

    const oldEvents: CoordinatorBypassEvent[] = [
      {
        id: "ev_historical",
        createdAt: 9500, // before processStartTime
        data: {
          item: {
            type: "commandExecution",
            command: "gh pr merge 123",
          },
        },
      },
    ];
    const oldHits = filterCoordinatorBypassEvents(
      oldEvents,
      processStartTime,
      seen,
    );
    assert.equal(
      oldHits.length,
      0,
      "старые события до старта процесса игнорируются",
    );

    const newEvents: CoordinatorBypassEvent[] = [
      {
        id: "ev_fresh",
        createdAt: 10500, // after processStartTime
        data: {
          item: {
            type: "commandExecution",
            command: "gh pr merge 123",
          },
        },
      },
    ];
    const newHits = filterCoordinatorBypassEvents(
      newEvents,
      processStartTime,
      seen,
    );
    assert.equal(newHits.length, 1);
    assert.equal(newHits[0]!.rule, "gh-pr-merge");

    // Replay of same event is ignored via seen cache
    const replayHits = filterCoordinatorBypassEvents(
      newEvents,
      processStartTime,
      seen,
    );
    assert.equal(replayHits.length, 0);
  });

  it("Lock 2b & 3c: all RU and EN role instructions stay within ROLE_INSTRUCTIONS_MAX (2500 chars)", () => {
    for (const lang of ["ru", "en"] as const) {
      const t = createT(lang);
      for (const id of ROLE_IDS) {
        const composed = roleInstructions(id, { t });
        assert.ok(
          composed.length <= ROLE_INSTRUCTIONS_MAX,
          `${lang}:${id} length ${composed.length} exceeds ${ROLE_INSTRUCTIONS_MAX}`,
        );
      }
      assert.match(
        roleInstructions("orchestrator", { t }),
        /bb orchestrator release/,
      );
    }
  });

  it("Lock 3a: docsForChanges always includes docs/adr/ when hasAdrDir is true and code changed", () => {
    const docs = docsForChanges(
      ["Sources/PasteboardPolicy.swift"],
      { "Sources/": ["docs/spec/"] },
      { hasAdrDir: true },
    );
    assert.deepEqual(docs, ["docs/adr/", "docs/spec/"]);

    // Test files changes do not count as code changes for ADR gate
    const testOnlyDocs = docsForChanges(
      ["tests/PasteboardPolicy.test.ts", "sub/Tests/helper.spec.js"],
      { "tests/": ["docs/spec/"] },
      { hasAdrDir: true },
    );
    assert.deepEqual(testOnlyDocs, ["docs/spec/"]);
  });

  it("Lock 3: isCodeFile correctly identifies code vs non-code/test paths", () => {
    assert.equal(isCodeFile("src/release.ts"), true);
    assert.equal(isCodeFile("Sources/App.swift"), true);
    assert.equal(isCodeFile("docs/specs/orchestrator.md"), false);
    assert.equal(isCodeFile("README.md"), false);
    assert.equal(isCodeFile("tests/unit.test.ts"), false);
    assert.equal(isCodeFile("plugins/foo/tests/bar.ts"), false);
    assert.equal(isCodeFile("sub/Tests/baz.ts"), false);
    assert.equal(isCodeFile("src/foo.test.ts"), false);
    assert.equal(isCodeFile("src/foo.spec.js"), false);
  });

  it("Lock 3b: buildAdrAuditNote flags code changes without ADR update unless --no-adr or trailer present", () => {
    const warnNote = buildAdrAuditNote({
      changed: ["Sources/PasteboardPolicy.swift", "docs/spec/00-architecture.md"],
      hasAdrDir: true,
      commits: [
        {
          sha: "abc",
          authorName: "Dev",
          authorEmail: "dev@example.com",
          committerName: "Dev",
          committerEmail: "dev@example.com",
          body: "fix: isolate pasteboard",
        },
      ],
    });
    assert.ok(warnNote && warnNote.includes("ВНИМАНИЕ"));

    // Changes to tests only do not produce an ADR warning
    const testOnlyNote = buildAdrAuditNote({
      changed: ["plugins/foo/tests/unit.test.ts", "tests/release.test.ts"],
      hasAdrDir: true,
      commits: [],
    });
    assert.equal(testOnlyNote, null);

    const withOptOut = buildAdrAuditNote({
      changed: ["Sources/PasteboardPolicy.swift"],
      hasAdrDir: true,
      noAdr: "pure bugfix within existing ADR-0009 contract",
      commits: [],
    });
    assert.equal(
      withOptOut,
      "ADR opt-out (--no-adr): pure bugfix within existing ADR-0009 contract",
    );

    const withTrailer = buildAdrAuditNote({
      changed: ["Sources/PasteboardPolicy.swift"],
      hasAdrDir: true,
      commits: [
        {
          sha: "abc",
          authorName: "Dev",
          authorEmail: "dev@example.com",
          committerName: "Dev",
          committerEmail: "dev@example.com",
          body: "fix: isolate pasteboard\n\nAdr-not-needed: trivial fix",
        },
      ],
    });
    assert.equal(withTrailer, null);

    const withAdrAndIndex = buildAdrAuditNote({
      changed: [
        "Sources/PasteboardPolicy.swift",
        "docs/adr/0011-pasteboard.md",
        "docs/adr/README.md",
      ],
      hasAdrDir: true,
      commits: [],
    });
    assert.equal(withAdrAndIndex, null);

    // Outdated ADR index produces localized warning
    const outdatedIndex = buildAdrAuditNote({
      changed: ["Sources/PasteboardPolicy.swift", "docs/adr/0011-pasteboard.md"],
      hasAdrDir: true,
      commits: [],
      existingAdrIndexes: ["docs/adr/README.md"],
    });
    assert.ok(outdatedIndex && outdatedIndex.includes("индекс docs/adr/README.md"));

    // English localized notes
    const enT = createT("en");
    const enWarn = buildAdrAuditNote({
      changed: ["Sources/PasteboardPolicy.swift"],
      hasAdrDir: true,
      commits: [],
      t: enT,
    });
    assert.ok(enWarn && enWarn.includes("ADR check (WARNING)"));

    const enIndexOutdated = buildAdrAuditNote({
      changed: ["Sources/PasteboardPolicy.swift", "docs/adr/0011-pasteboard.md"],
      hasAdrDir: true,
      commits: [],
      existingAdrIndexes: ["docs/adr/README.md"],
      t: enT,
    });
    assert.ok(enIndexOutdated && enIndexOutdated.includes("files in docs/adr/ were modified"));
  });
});
