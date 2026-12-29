import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG, validateConfig } from "../src/config.js";

test("§11.1 / §5.1: Default config has enabled: false and passes validation", () => {
  assert.equal(DEFAULT_CONFIG.enabled, false);
  const res = validateConfig(DEFAULT_CONFIG);
  assert.equal(res.valid, true);
  assert.equal(res.errors.length, 0);
  assert.ok(res.config);
});

test("§7: Unknown top-level key causes validation failure and disables plugin", () => {
  const bad = {
    ...DEFAULT_CONFIG,
    unknownKey: "illegal",
  };
  const res = validateConfig(bad);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('Unknown configuration property: "unknownKey"')));
});

test("§7: Unknown key in protect causes validation failure", () => {
  const bad = {
    ...DEFAULT_CONFIG,
    protect: {
      ...DEFAULT_CONFIG.protect,
      bogusProtectRule: 123,
    },
  };
  const res = validateConfig(bad);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('Unknown property in "protect": "bogusProtectRule"')));
});

test("§7: Unknown module name causes validation failure", () => {
  const bad = {
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "unsupported.module": { enabled: true },
    },
  };
  const res = validateConfig(bad);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('Unknown module: "unsupported.module"')));
});

test("§7: Unknown key inside a module causes validation failure", () => {
  const bad = {
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.deleteArchived": {
        ...DEFAULT_CONFIG.modules["threads.deleteArchived"],
        unknownField: true,
      },
    },
  };
  const res = validateConfig(bad);
  assert.equal(res.valid, false);
  assert.ok(
    res.errors.some((e) =>
      e.includes('Unknown property in module "threads.deleteArchived": "unknownField"'),
    ),
  );
});

test("§7: Unknown nested key inside a module causes validation failure", () => {
  const bad = {
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": {
        ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
        archiveHiddenSubagents: {
          ...DEFAULT_CONFIG.modules["threads.archiveIdle"].archiveHiddenSubagents,
          unknownField: true,
        },
      },
    },
  };
  const res = validateConfig(bad);
  assert.equal(res.valid, false);
  assert.ok(
    res.errors.some((e) =>
      e.includes(
        'Unknown property in "threads.archiveIdle.archiveHiddenSubagents": "unknownField"',
      ),
    ),
  );
});

test("§6.2 / §7: threads.archiveIdle accepts the documented idleDays key", () => {
  const res = validateConfig({
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": {
        ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
        idleDays: 60,
      },
    },
  });
  assert.equal(res.valid, true);
  assert.equal(res.config?.modules["threads.archiveIdle"].idleDays, 60);
});

test("§7: legacy threads.archiveIdle.afterDays is rejected as an unknown key", () => {
  const res = validateConfig({
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": {
        ...DEFAULT_CONFIG.modules["threads.archiveIdle"],
        afterDays: 60,
      },
    },
  });
  assert.equal(res.valid, false);
  assert.ok(
    res.errors.some((e) =>
      e.includes('Unknown property in module "threads.archiveIdle": "afterDays"'),
    ),
  );
});

test("§7: Unknown module in a machine override causes validation failure", () => {
  const res = validateConfig({
    ...DEFAULT_CONFIG,
    machines: {
      "host-1": {
        "unsupported.module": { enabled: true },
      },
    },
  });
  assert.equal(res.valid, false);
  assert.ok(
    res.errors.some((e) =>
      e.includes('Unknown module in "machines.host-1": "unsupported.module"'),
    ),
  );
});

test("§7: Unknown key in backupCheck causes validation failure", () => {
  const bad = {
    ...DEFAULT_CONFIG,
    backupCheck: {
      ...DEFAULT_CONFIG.backupCheck,
      unknownField: true,
    },
  };
  const res = validateConfig(bad);
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes('Unknown property in "backupCheck": "unknownField"')));
});

test("§7: Non-object configuration fails validation", () => {
  assert.equal(validateConfig(null).valid, false);
  assert.equal(validateConfig("string").valid, false);
  assert.equal(validateConfig([]).valid, false);
});

test("mergeWithDefaults correctly overlays partial overrides", () => {
  const partial = {
    enabled: true,
    protect: {
      threads: ["thr-keep1", "thr-keep2"],
      projects: ["proj-keep"],
    },
    modules: {
      "threads.deleteArchived": {
        afterDays: 21,
      },
    },
  };
  const res = validateConfig(partial);
  assert.equal(res.valid, true);
  assert.equal(res.config?.enabled, true);
  assert.deepEqual(res.config?.protect.threads, ["thr-keep1", "thr-keep2"]);
  assert.deepEqual(res.config?.protect.projects, ["proj-keep"]);
  assert.equal(res.config?.protect.automationTargets, true); // preserved default
  assert.equal(res.config?.modules["threads.deleteArchived"].afterDays, 21);
  assert.equal(res.config?.modules["threads.deleteArchived"].maxPerRun, 50); // preserved default
});

test("§6.2 / §7: threads.archiveIdle.archiveRootThreads defaults to false and is kept false when omitted", () => {
  const res = validateConfig({
    enabled: true,
    modules: { "threads.archiveIdle": { enabled: true, idleDays: 30 } },
  });
  assert.equal(res.valid, true);
  assert.equal(DEFAULT_CONFIG.modules["threads.archiveIdle"].archiveRootThreads, false);
  assert.equal(res.config?.modules["threads.archiveIdle"].archiveRootThreads, false);
});

test("§6.2 / §7: threads.archiveIdle.archiveRootThreads accepts an explicit true", () => {
  const res = validateConfig({
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": { ...DEFAULT_CONFIG.modules["threads.archiveIdle"], archiveRootThreads: true },
    },
  });
  assert.equal(res.valid, true);
  assert.equal(res.config?.modules["threads.archiveIdle"].archiveRootThreads, true);
});

test("§7: non-boolean threads.archiveIdle.archiveRootThreads fails validation", () => {
  const res = validateConfig({
    ...DEFAULT_CONFIG,
    modules: {
      ...DEFAULT_CONFIG.modules,
      "threads.archiveIdle": { ...DEFAULT_CONFIG.modules["threads.archiveIdle"], archiveRootThreads: "yes" },
    },
  });
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("archiveRootThreads")));
});

test("D5: full pre-PLUG-628 config without new keys validates and populates §7 defaults", () => {
  const legacyConfig = {
    enabled: true,
    protect: {
      threads: ["t-veto"],
      projects: ["proj_demo"],
      automationTargets: true,
      orchestratorRescue: true,
    },
    backupCheck: {
      enabled: true,
      maxAgeHours: 26,
      minFreeDiskGb: 5,
      service: "backup-bb.service",
    },
    modules: {
      "threads.deleteArchived": {
        enabled: true,
        mode: "apply",
        afterDays: 21,
        hiddenAfterDays: 5,
        perProject: { proj_demo: 30 },
        maxPerRun: 40,
        schedule: "0 * * * *",
      },
      "threads.archiveIdle": {
        enabled: false,
        idleDays: 30,
        schedule: "0 2 * * *",
        archiveRootThreads: false,
        archiveHiddenSubagents: {
          enabled: false,
          afterDays: 2,
          origins: ["tasks"],
        },
      },
      "git.copies": { enabled: false, projects: {}, idleDays: 10 },
      "storage.native": { enabled: true, mode: "report", deleteStorageOnArchive: true, rescan: "0 4 * * *" },
      "storage.heavyArtifacts": { enabled: false, mode: "report", idleDays: 14, minFileMb: 50 },
      "host.tmp": { enabled: false, mode: "report", ageDays: 7 },
      "host.providerSessions": { enabled: false, mode: "report", ageDays: 14, providers: ["devin"] },
      "report.health": { enabled: true, heavyThreadEvents: 25000, schedule: "0 8 * * *" },
    },
    machines: {},
  };

  const res = validateConfig(legacyConfig);
  assert.equal(res.valid, true, JSON.stringify(res.errors));
  assert.equal(res.config?.protect.orchestratorRescueColdStoreGraceDays, 7);
  assert.deepEqual(res.config?.modules["threads.coldStore"], {
    enabled: false,
    mode: "report",
    afterDays: 3,
    hiddenAfterDays: 1,
    perProject: {},
    maxPerRun: 200,
    maxMoving: 30,
    coldDeleteAfterDays: null,
    schedule: "15 * * * *",
  });
  assert.equal(res.config?.modules["threads.deleteArchived"].mode, "apply");
  assert.equal(res.config?.modules["threads.deleteArchived"].afterDays, 21);
  assert.equal(res.config?.modules["threads.deleteArchived"].maxPerRun, 40);
});

test("D6: invalid new config keys and values fail validation", () => {
  const cases: Array<{ name: string; raw: unknown }> = [
    {
      name: "unknown key in threads.coldStore",
      raw: {
        ...DEFAULT_CONFIG,
        modules: {
          ...DEFAULT_CONFIG.modules,
          "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], bogusKey: true },
        },
      },
    },
    {
      name: "maxMoving: 0",
      raw: {
        ...DEFAULT_CONFIG,
        modules: {
          ...DEFAULT_CONFIG.modules,
          "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], maxMoving: 0 },
        },
      },
    },
    {
      name: "maxPerRun: 1.5",
      raw: {
        ...DEFAULT_CONFIG,
        modules: {
          ...DEFAULT_CONFIG.modules,
          "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], maxPerRun: 1.5 },
        },
      },
    },
    {
      name: "coldDeleteAfterDays: 0",
      raw: {
        ...DEFAULT_CONFIG,
        modules: {
          ...DEFAULT_CONFIG.modules,
          "threads.coldStore": { ...DEFAULT_CONFIG.modules["threads.coldStore"], coldDeleteAfterDays: 0 },
        },
      },
    },
    {
      name: "orchestratorRescueColdStoreGraceDays: '7'",
      raw: {
        ...DEFAULT_CONFIG,
        protect: {
          ...DEFAULT_CONFIG.protect,
          orchestratorRescueColdStoreGraceDays: "7",
        },
      },
    },
  ];

  for (const c of cases) {
    const res = validateConfig(c.raw);
    assert.equal(res.valid, false, `expected validation error for ${c.name}`);
  }
});
