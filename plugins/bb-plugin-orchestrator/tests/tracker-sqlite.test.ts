import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import {
  resolveTasksDbPath,
  readLocalTrackerTaskStatus,
  trackerStatusViaCli,
} from "../src/shadow-reconcile.js";
import { INVALID_TASK_KEYS } from "./helpers/tracker-task-keys.js";

function setupTempTasksDb(): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "bb-tasks-test-"));
  const dbPath = join(dir, "tasks.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      prefix TEXT NOT NULL UNIQUE COLLATE NOCASE
    );
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      number INTEGER NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE task_key_aliases (
      prefix TEXT NOT NULL COLLATE NOCASE,
      number INTEGER NOT NULL,
      task_id TEXT NOT NULL,
      PRIMARY KEY (prefix, number)
    );
    INSERT INTO projects VALUES ('proj-plug', 'PLUG');
    INSERT INTO projects VALUES ('proj-other', 'OTHER');
    INSERT INTO tasks VALUES ('t-plug-1', 'proj-plug', 1, 'done');
    INSERT INTO tasks VALUES ('t-plug-2', 'proj-plug', 2, 'in_progress');
    INSERT INTO tasks VALUES ('t-plug-3', 'proj-plug', 3, 'canceled');
    INSERT INTO tasks VALUES ('t-other-10', 'proj-other', 10, 'todo');
    INSERT INTO task_key_aliases VALUES ('LEGACYPLUG', 1, 't-plug-1');
  `);
  db.close();
  return {
    dir,
    dbPath,
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    },
  };
}

test("readLocalTrackerTaskStatus: читает статус по основному префиксу и алиасам", () => {
  const { dbPath, cleanup } = setupTempTasksDb();
  try {
    assert.equal(readLocalTrackerTaskStatus("PLUG-1", dbPath), "done");
    assert.equal(readLocalTrackerTaskStatus("plug-1", dbPath), "done"); // case-insensitive
    assert.equal(readLocalTrackerTaskStatus("  PLUG-1\t", dbPath), "done"); // trim всего ключа
    assert.equal(readLocalTrackerTaskStatus("PLUG-2", dbPath), "in_progress");
    assert.equal(readLocalTrackerTaskStatus("PLUG-3", dbPath), "canceled");
    assert.equal(readLocalTrackerTaskStatus("OTHER-10", dbPath), "todo");

    // Алиас
    assert.equal(readLocalTrackerTaskStatus("LEGACYPLUG-1", dbPath), "done");
    assert.equal(readLocalTrackerTaskStatus("legacyplug-1", dbPath), "done");

    // Несуществующий ключ в читаемой базе — null, а не ошибка и не CLI-фоллбэк
    assert.equal(readLocalTrackerTaskStatus("PLUG-999", dbPath), null);
    assert.equal(readLocalTrackerTaskStatus("UNKNOWN-1", dbPath), null);

    // Канонический anchored-формат BB Tasks: невалидные ключи отсекаются на парсинге.
    for (const bogus of INVALID_TASK_KEYS) {
      assert.equal(
        readLocalTrackerTaskStatus(bogus, dbPath),
        null,
        `невалидный ключ ${JSON.stringify(bogus)} должен давать null`,
      );
    }
  } finally {
    cleanup();
  }
});

test("readLocalTrackerTaskStatus: невалидный ключ отсекается до раскрытия пути и открытия БД", () => {
  const missingPath = join(tmpdir(), "missing-tracker-db-parse-first.db");
  for (const bogus of INVALID_TASK_KEYS) {
    assert.equal(
      readLocalTrackerTaskStatus(bogus, missingPath),
      null,
      `parse-first: ${JSON.stringify(bogus)} не должен доходить до missing-file error`,
    );
  }
});

test("readLocalTrackerTaskStatus: гарантированно закрывает соединение в finally", () => {
  const { dir, dbPath, cleanup } = setupTempTasksDb();
  try {
    // Многократное чтение не исчерпывает дескрипторы
    for (let i = 0; i < 50; i++) {
      assert.equal(readLocalTrackerTaskStatus("PLUG-1", dbPath), "done");
    }

    // Ошибка во время чтения (отсутствует таблица алиасов) тоже проходит
    // через finally: close вызывается ровно для открытого соединения.
    const brokenPath = join(dir, "missing-alias-table.db");
    const setup = new DatabaseSync(brokenPath);
    setup.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, prefix TEXT NOT NULL UNIQUE COLLATE NOCASE);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER NOT NULL, status TEXT NOT NULL);
      INSERT INTO projects VALUES ('proj-plug', 'PLUG');
    `);
    setup.close();

    const originalClose = DatabaseSync.prototype.close;
    let closeCalls = 0;
    DatabaseSync.prototype.close = function (this: DatabaseSync): void {
      closeCalls += 1;
      originalClose.call(this);
    };
    try {
      assert.throws(
        () => readLocalTrackerTaskStatus("PLUG-999", brokenPath),
        /task_key_aliases/,
      );
      assert.equal(closeCalls, 1, "db.close() обязан выполниться при ошибке запроса");
    } finally {
      DatabaseSync.prototype.close = originalClose;
    }
  } finally {
    cleanup();
  }
});

test("resolveTasksDbPath: каноническая цепочка разрешения из 5 уровней", () => {
  const originalEnvTasksDb = process.env.BB_TASKS_DB_PATH;
  const originalEnvDataDir = process.env.BB_DATA_DIR;
  try {
    delete process.env.BB_TASKS_DB_PATH;
    delete process.env.BB_DATA_DIR;

    // 1) Явный tasksDbPath
    assert.equal(
      resolveTasksDbPath("/explicit/path.db"),
      "/explicit/path.db",
    );

    // 2) BB_TASKS_DB_PATH
    process.env.BB_TASKS_DB_PATH = "/env/tasks.db";
    assert.equal(resolveTasksDbPath(), "/env/tasks.db");
    assert.equal(
      resolveTasksDbPath(undefined, "/exp/data"),
      "/env/tasks.db",
      "BB_TASKS_DB_PATH приоритетнее experimental_dataDir",
    );
    // Явный путь всё равно приоритетнее
    assert.equal(
      resolveTasksDbPath("/explicit/override.db"),
      "/explicit/override.db",
    );
    delete process.env.BB_TASKS_DB_PATH;

    // 3) experimental_dataDir
    assert.equal(
      resolveTasksDbPath(undefined, "/exp/data"),
      join("/exp/data", "plugins", "tasks", "data.db"),
    );

    // 4) BB_DATA_DIR
    process.env.BB_DATA_DIR = "/env/data-dir";
    assert.equal(
      resolveTasksDbPath(undefined, "/exp/data"),
      join("/exp/data", "plugins", "tasks", "data.db"),
      "experimental_dataDir приоритетнее BB_DATA_DIR",
    );
    assert.equal(
      resolveTasksDbPath(),
      join("/env/data-dir", "plugins", "tasks", "data.db"),
    );
    delete process.env.BB_DATA_DIR;

    // 5) Дефолтный путь
    assert.equal(
      resolveTasksDbPath(),
      join(homedir(), ".bb", "plugins", "tasks", "data.db"),
    );
  } finally {
    if (originalEnvTasksDb !== undefined) {
      process.env.BB_TASKS_DB_PATH = originalEnvTasksDb;
    } else {
      delete process.env.BB_TASKS_DB_PATH;
    }
    if (originalEnvDataDir !== undefined) {
      process.env.BB_DATA_DIR = originalEnvDataDir;
    } else {
      delete process.env.BB_DATA_DIR;
    }
  }
});

test("trackerStatusViaCli: прямое чтение SQLite не вызывает cli.run (негативная проверка)", async () => {
  const { dbPath, cleanup } = setupTempTasksDb();
  const cliCalls: { args: string[]; opts?: { timeoutMs?: number } }[] = [];
  const fakeCli = {
    run: async (args: string[], opts?: { timeoutMs?: number }) => {
      cliCalls.push({ args, opts });
      return { exitCode: 0, stdout: JSON.stringify({ task: { status: "from_cli" } }) };
    },
  };
  try {
    const fn = trackerStatusViaCli(fakeCli, { tasksDbPath: dbPath });
    const status = await fn("PLUG-1");
    assert.equal(status, "done");
    const missingStatus = await fn("PLUG-999");
    assert.equal(missingStatus, null, "valid key missing from readable SQLite is a null answer, not a CLI fallback");
    assert.equal(cliCalls.length, 0, "CLI run must NOT be called when SQLite db exists and is readable");
  } finally {
    cleanup();
  }
});

test("trackerStatusViaCli: аварийный фоллбэк на CLI при отсутствии файла БД с таймаутом 10 с", async () => {
  const cliCalls: { args: string[]; opts?: { timeoutMs?: number } }[] = [];
  const fakeCli = {
    run: async (args: string[], opts?: { timeoutMs?: number }) => {
      cliCalls.push({ args, opts });
      return { exitCode: 0, stdout: JSON.stringify({ task: { status: "from_cli" } }) };
    },
  };

  const fn = trackerStatusViaCli(fakeCli, {
    tasksDbPath: join(tmpdir(), "nonexistent-tasks-db-12345.db"),
  });
  const status = await fn("PLUG-1");
  assert.equal(status, "from_cli");
  assert.equal(cliCalls.length, 1);
  assert.deepEqual(cliCalls[0]!.args, ["tasks", "show", "PLUG-1", "--json"]);
  assert.equal(cliCalls[0]!.opts?.timeoutMs, 10_000, "Timeout in shadow-reconcile CLI fallback must be 10 000 ms");
});

test("trackerStatusViaCli: аварийный фоллбэк на CLI при повреждённой БД SQLite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bb-corrupt-db-"));
  const corruptDbPath = join(dir, "corrupt.db");
  writeFileSync(corruptDbPath, "not an sqlite database file");
  const cliCalls: { args: string[]; opts?: { timeoutMs?: number } }[] = [];
  const fakeCli = {
    run: async (args: string[], opts?: { timeoutMs?: number }) => {
      cliCalls.push({ args, opts });
      return { exitCode: 0, stdout: JSON.stringify({ task: { status: "recovered_cli" } }) };
    },
  };

  try {
    const fn = trackerStatusViaCli(fakeCli, { tasksDbPath: corruptDbPath });
    const status = await fn("PLUG-1");
    assert.equal(status, "recovered_cli");
    assert.equal(cliCalls.length, 1);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

test("trackerStatusViaCli: невалидные ключи не вызывают cli.run даже при missing/corrupt SQLite", async () => {
  const missingPath = join(tmpdir(), "missing-invalid-keys-tracker.db");
  const missingCalls: string[][] = [];
  const missingCli = {
    run: async (args: string[]) => {
      missingCalls.push(args);
      return { exitCode: 0, stdout: JSON.stringify({ task: { status: "must_not_be_used" } }) };
    },
  };
  const missingFn = trackerStatusViaCli(missingCli, { tasksDbPath: missingPath });
  for (const bogus of INVALID_TASK_KEYS) {
    assert.equal(await missingFn(bogus), null, `missing db: ${JSON.stringify(bogus)}`);
  }
  assert.equal(missingCalls.length, 0, "missing SQLite: invalid keys must stop at parsing before CLI fallback");

  const dir = mkdtempSync(join(tmpdir(), "bb-corrupt-invalid-keys-"));
  const corruptPath = join(dir, "corrupt.db");
  writeFileSync(corruptPath, "not sqlite");
  try {
    const corruptCalls: string[][] = [];
    const corruptCli = {
      run: async (args: string[]) => {
        corruptCalls.push(args);
        return { exitCode: 0, stdout: JSON.stringify({ task: { status: "must_not_be_used" } }) };
      },
    };
    const corruptFn = trackerStatusViaCli(corruptCli, { tasksDbPath: corruptPath });
    for (const bogus of INVALID_TASK_KEYS) {
      assert.equal(await corruptFn(bogus), null, `corrupt db: ${JSON.stringify(bogus)}`);
    }
    assert.equal(corruptCalls.length, 0, "corrupt SQLite: invalid keys must stop at parsing before CLI fallback");
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});
