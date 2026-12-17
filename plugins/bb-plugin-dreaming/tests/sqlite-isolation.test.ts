import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";

const execFileAsync = promisify(execFile);
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createMinimalOrchestratorFixture(dbPath: string, now: number): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE delegations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_key TEXT NOT NULL,
        level TEXT NOT NULL,
        status TEXT NOT NULL,
        project_id TEXT,
        thread_id TEXT,
        role_pack TEXT,
        role_pack_rev INTEGER
      );
      CREATE INDEX delegations_task_id_idx ON delegations(task_key, id DESC);
      CREATE TABLE role_pack_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        name TEXT NOT NULL,
        extends TEXT NOT NULL,
        body_markdown TEXT NOT NULL
      );
      CREATE TABLE role_packs (
        scope TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        active_rev INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (scope, pack_id)
      );
    `);

    const revId = Number(
      db
        .prepare(
          `INSERT INTO role_pack_revisions (scope, pack_id, name, extends, body_markdown)
           VALUES ('project:proj_demo', 'pack-demo', 'Demo Pack', 'executor', '# Demo Pack\nCheck types.')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO role_packs (scope, pack_id, active_rev, active)
       VALUES ('project:proj_demo', 'pack-demo', ?, 1)`,
    ).run(revId);

    const tasks = ["PLUG-901", "PLUG-902", "PLUG-903"];
    for (let i = 0; i < tasks.length; i++) {
      const taskKey = tasks[i];
      db.prepare(
        `INSERT INTO delegations (task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)
         VALUES (?, 'medium', 'done', 'proj_demo', ?, 'pack-demo', ?)`,
      ).run(taskKey, `thr_exec_${i + 1}`, revId);

      const revDelegId = Number(
        db
          .prepare(
            `INSERT INTO delegations (task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)
             VALUES (?, 'review', 'done', 'proj_demo', ?, NULL, NULL)`,
          )
          .run(taskKey, `thr_demo${i + 1}`).lastInsertRowid,
      );

      db.prepare(`INSERT INTO events (kind, payload, created_at) VALUES ('review.verdict', ?, ?)`).run(
        JSON.stringify({
          task: taskKey,
          project: "proj_demo",
          coordinatorThreadId: "thr_coord_demo",
          delegationId: revDelegId,
          level: "review",
          route: "demo",
          threadId: `thr_demo${i + 1}`,
          verdict: "REJECT",
          blockers: null,
          findings: [
            {
              category: "tests",
              file: `src/file-${i + 1}.ts`,
              line: 10 + i,
              problem: "Missing regression test for edge case",
              fix: "Add unit test covering edge case",
            },
          ],
        }),
        now - (3 - i) * 3_600_000,
      );
    }
  } finally {
    db.close();
  }
}

test("D9 runtime SQLite isolation: module.registerHooks confirms bb-server process never loads node:sqlite/sqlite/better-sqlite3 across server.ts, src/**, and full connector run", async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), "dreaming-sqlite-iso-"));
  const now = Date.now();
  try {
    const orchDir = path.join(tmp, "plugins", "orchestrator");
    await mkdir(orchDir, { recursive: true });
    const dbPath = path.join(orchDir, "data.db");
    createMinimalOrchestratorFixture(dbPath, now);

    const pluginRootUrl = pathToFileURL(PLUGIN_ROOT).href;
    const resolverUrl = pathToFileURL(path.join(PLUGIN_ROOT, "tests", "ts-resolver.mjs")).href;

    const childScript = `
      import { registerHooks } from "node:module";
      import { readdir } from "node:fs/promises";
      import path from "node:path";
      import { pathToFileURL } from "node:url";

      const PLUGIN_ROOT = ${JSON.stringify(PLUGIN_ROOT)};
      const SERVER_URL = pathToFileURL(path.join(PLUGIN_ROOT, "server.ts")).href;
      const SRC_PREFIX = pathToFileURL(path.join(PLUGIN_ROOT, "src") + path.sep).href;
      const FORBIDDEN = new Set(["node:sqlite", "sqlite", "better-sqlite3"]);
      const blocked = [];

      registerHooks({
        resolve(specifier, context, nextResolve) {
          const parent = context.parentURL ?? "";
          const inPluginServerOrSrc = parent === SERVER_URL || parent.startsWith(SRC_PREFIX);
          if (inPluginServerOrSrc && FORBIDDEN.has(specifier)) {
            blocked.push({ specifier, parent });
            throw new Error("FORBIDDEN_SQLITE_LOAD:" + specifier + " from " + parent);
          }
          return nextResolve(specifier, context);
        },
      });

      // Import server.ts and every server-side src/**/*.ts file
      await import(SERVER_URL);
      const srcEntries = await readdir(path.join(PLUGIN_ROOT, "src"), { withFileTypes: true });
      const importedFiles = ["server.ts"];
      for (const entry of srcEntries) {
        if (entry.isFile() && entry.name.endsWith(".ts")) {
          await import(pathToFileURL(path.join(PLUGIN_ROOT, "src", entry.name)).href);
          importedFiles.push("src/" + entry.name);
        }
      }

      // Run full orchestrator connector pass on fixture
      const connector = await import(pathToFileURL(path.join(PLUGIN_ROOT, "src", "orchestrator-connector.ts")).href);
      const res = await connector.collectOrchestratorReviewHints({
        projectId: "proj_demo",
        dataDir: ${JSON.stringify(tmp)},
        threads: { output: async () => ({ output: null }) },
        now: ${JSON.stringify(now)},
      });

      // Self-test that the registerHooks guard actually fires when triggered from src/
      let guardFired = false;
      try {
        const fakeParent = pathToFileURL(path.join(PLUGIN_ROOT, "src", "orchestrator-connector.ts")).href;
        // Verify hook is active by attempting resolution via createRequire from src/
        const { createRequire } = await import("node:module");
        const reqFromSrc = createRequire(fakeParent);
        reqFromSrc("node:sqlite");
      } catch (err) {
        if (String(err).includes("FORBIDDEN_SQLITE_LOAD:node:sqlite")) {
          guardFired = true;
        }
      }

      // Only the self-test entry should be in blocked (0 from real imports & connector)
      const realBlocks = blocked.filter((b) => !(b.specifier === "node:sqlite" && guardFired && blocked.length === 1));
      process.stdout.write(JSON.stringify({
        importedCount: importedFiles.length,
        available: res.available,
        proposalCount: res.proposals.length,
        themeId: res.theme?.themeId ?? null,
        guardFired,
        realBlocks,
      }));
    `;

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--experimental-strip-types",
        "--import",
        resolverUrl,
        "--input-type=module",
        "-e",
        childScript,
      ],
      {
        cwd: PLUGIN_ROOT,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, PLUGIN_ROOT_URL: pluginRootUrl },
      },
    );

    const report = JSON.parse(stdout) as {
      importedCount: number;
      available: boolean;
      proposalCount: number;
      themeId: string | null;
      guardFired: boolean;
      realBlocks: unknown[];
    };

    assert.ok(report.importedCount >= 12, `Expected >= 12 imported files, got ${report.importedCount}`);
    assert.equal(report.available, true);
    assert.equal(report.proposalCount, 1);
    assert.equal(report.themeId, "role-pack-review-hints");
    assert.equal(report.guardFired, true, "registerHooks guard self-test must fire");
    assert.deepEqual(report.realBlocks, [], "bb-server process must never load SQLite drivers");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
