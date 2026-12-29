import type { HousekeepingConfig, ModulesConfig, ModuleMode } from "./types.js";

export const DEFAULT_CONFIG: HousekeepingConfig = {
  enabled: false,
  protect: {
    threads: [],
    projects: [],
    automationTargets: true,
    orchestratorRescue: true,
    orchestratorRescueColdStoreGraceDays: 7,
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
      mode: "report",
      afterDays: 14,
      perProject: {},
      maxPerRun: 50,
      schedule: "0 * * * *",
    },
    "threads.coldStore": {
      enabled: false,
      mode: "report",
      afterDays: 3,
      hiddenAfterDays: 1,
      perProject: {},
      maxPerRun: 200,
      maxMoving: 30,
      coldDeleteAfterDays: null,
      schedule: "15 * * * *",
    },
    "threads.archiveIdle": {
      enabled: false,
      idleDays: 30,
      schedule: "0 2 * * *",
      archiveRootThreads: false,
      archiveHiddenSubagents: {
        enabled: false,
        afterDays: 2,
        origins: ["tasks", "advisor", "perspectives", "catchup", "live-call-spike"],
      },
    },
    "git.copies": {
      enabled: false,
      projects: {},
      idleDays: 10,
    },
    "storage.native": {
      enabled: true,
      mode: "report",
      deleteStorageOnArchive: true,
      rescan: "0 4 * * *",
    },
    "storage.heavyArtifacts": {
      enabled: false,
      mode: "report",
      idleDays: 14,
      minFileMb: 50,
      directories: ["*venv*", "node_modules", "__pycache__", ".pytest_cache", ".ruff_cache", "target", "build"],
      fileExtensions: [".tar", ".gz", ".zip", ".db", ".sqlite", ".bak", ".dump"],
    },
    "host.tmp": {
      enabled: false,
      mode: "report",
      ageDays: 7,
      protectedNames: [".X11-unix", ".ICE-unix", ".Test-unix", ".font-unix", "systemd-private*"],
    },
    "host.providerSessions": {
      enabled: false,
      mode: "report",
      ageDays: 14,
      providers: ["devin"],
    },
    "report.health": {
      enabled: true,
      heavyThreadEvents: 25000,
      schedule: "0 8 * * *",
    },
  },
  machines: {},
};

const KNOWN_TOP_LEVEL_KEYS = new Set(["enabled", "protect", "backupCheck", "modules", "machines"]);
const KNOWN_PROTECT_KEYS = new Set([
  "threads",
  "projects",
  "automationTargets",
  "orchestratorRescue",
  "orchestratorRescueColdStoreGraceDays",
]);
const KNOWN_BACKUP_CHECK_KEYS = new Set(["enabled", "maxAgeHours", "minFreeDiskGb", "service", "command"]);
const KNOWN_MODULE_NAMES = new Set([
  "threads.deleteArchived",
  "threads.coldStore",
  "threads.archiveIdle",
  "git.copies",
  "storage.native",
  "storage.heavyArtifacts",
  "host.tmp",
  "host.providerSessions",
  "report.health",
]);

const KNOWN_MODULE_KEYS: Record<keyof ModulesConfig, ReadonlySet<string>> = {
  "threads.deleteArchived": new Set([
    "enabled",
    "mode",
    "afterDays",
    "hiddenAfterDays",
    "perProject",
    "maxPerRun",
    "schedule",
  ]),
  "threads.coldStore": new Set([
    "enabled",
    "mode",
    "afterDays",
    "hiddenAfterDays",
    "perProject",
    "maxPerRun",
    "maxMoving",
    "coldDeleteAfterDays",
    "schedule",
  ]),
  "threads.archiveIdle": new Set([
    "enabled",
    "mode",
    "idleDays",
    "schedule",
    "archiveRootThreads",
    "archiveHiddenSubagents",
  ]),
  "git.copies": new Set(["enabled", "mode", "projects", "idleDays"]),
  "storage.native": new Set([
    "enabled",
    "mode",
    "deleteStorageOnArchive",
    "rescan",
  ]),
  "storage.heavyArtifacts": new Set([
    "enabled",
    "mode",
    "idleDays",
    "minFileMb",
    "directories",
    "fileExtensions",
  ]),
  "host.tmp": new Set(["enabled", "mode", "ageDays", "protectedNames"]),
  "host.providerSessions": new Set(["enabled", "mode", "ageDays", "providers"]),
  "report.health": new Set(["enabled", "heavyThreadEvents", "schedule"]),
};

const KNOWN_ARCHIVE_HIDDEN_SUBAGENT_KEYS = new Set([
  "enabled",
  "afterDays",
  "origins",
]);

const KNOWN_GIT_PROJECT_KEYS = new Set([
  "baseBranch",
  "protectedBranches",
  "idleDays",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return isPositiveNumber(value) && Number.isInteger(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateModuleConfig(
  moduleName: string,
  moduleConfig: Record<string, unknown>,
  errors: string[],
): void {
  const knownModuleName = moduleName as keyof ModulesConfig;
  const allowedKeys = KNOWN_MODULE_KEYS[knownModuleName];
  if (!allowedKeys) {
    errors.push(`Unknown module: "${moduleName}"`);
    return;
  }

  for (const key of Object.keys(moduleConfig)) {
    if (!allowedKeys.has(key)) {
      errors.push(`Unknown property in module "${moduleName}": "${key}"`);
    }
  }

  if (moduleConfig.enabled !== undefined && typeof moduleConfig.enabled !== "boolean") {
    errors.push(`"${moduleName}.enabled" must be a boolean`);
  }
  if (
    moduleConfig.mode !== undefined &&
    moduleConfig.mode !== "report" &&
    moduleConfig.mode !== "apply"
  ) {
    errors.push(`"${moduleName}.mode" must be "report" or "apply"`);
  }

  if (moduleName === "threads.deleteArchived") {
    if (moduleConfig.afterDays !== undefined && !isPositiveNumber(moduleConfig.afterDays)) {
      errors.push(`"threads.deleteArchived.afterDays" must be a positive number`);
    }
    if (
      moduleConfig.hiddenAfterDays !== undefined &&
      !isPositiveNumber(moduleConfig.hiddenAfterDays)
    ) {
      errors.push(`"threads.deleteArchived.hiddenAfterDays" must be a positive number`);
    }
    if (moduleConfig.perProject !== undefined) {
      if (!isPlainObject(moduleConfig.perProject)) {
        errors.push(`"threads.deleteArchived.perProject" must be an object`);
      } else {
        for (const [projectId, days] of Object.entries(moduleConfig.perProject)) {
          if (!isPositiveNumber(days)) {
            errors.push(
              `"threads.deleteArchived.perProject.${projectId}" must be a positive number`,
            );
          }
        }
      }
    }
    if (moduleConfig.maxPerRun !== undefined && !isPositiveInteger(moduleConfig.maxPerRun)) {
      errors.push(`"threads.deleteArchived.maxPerRun" must be a positive integer`);
    }
    if (
      moduleConfig.schedule !== undefined &&
      (typeof moduleConfig.schedule !== "string" || moduleConfig.schedule.trim() === "")
    ) {
      errors.push(`"threads.deleteArchived.schedule" must be a non-empty string`);
    }
  }

  if (moduleName === "threads.coldStore") {
    if (moduleConfig.afterDays !== undefined && !isPositiveNumber(moduleConfig.afterDays)) {
      errors.push(`"threads.coldStore.afterDays" must be a positive number`);
    }
    if (
      moduleConfig.hiddenAfterDays !== undefined &&
      !isPositiveNumber(moduleConfig.hiddenAfterDays)
    ) {
      errors.push(`"threads.coldStore.hiddenAfterDays" must be a positive number`);
    }
    if (moduleConfig.perProject !== undefined) {
      if (!isPlainObject(moduleConfig.perProject)) {
        errors.push(`"threads.coldStore.perProject" must be an object`);
      } else {
        for (const [projectId, days] of Object.entries(moduleConfig.perProject)) {
          if (!isPositiveNumber(days)) {
            errors.push(
              `"threads.coldStore.perProject.${projectId}" must be a positive number`,
            );
          }
        }
      }
    }
    if (moduleConfig.maxPerRun !== undefined && !isPositiveInteger(moduleConfig.maxPerRun)) {
      errors.push(`"threads.coldStore.maxPerRun" must be a positive integer`);
    }
    if (moduleConfig.maxMoving !== undefined && !isPositiveInteger(moduleConfig.maxMoving)) {
      errors.push(`"threads.coldStore.maxMoving" must be a positive integer`);
    }
    if (
      moduleConfig.coldDeleteAfterDays !== undefined &&
      moduleConfig.coldDeleteAfterDays !== null &&
      !isPositiveNumber(moduleConfig.coldDeleteAfterDays)
    ) {
      errors.push(`"threads.coldStore.coldDeleteAfterDays" must be null or a positive number`);
    }
    if (
      moduleConfig.schedule !== undefined &&
      (typeof moduleConfig.schedule !== "string" || moduleConfig.schedule.trim() === "")
    ) {
      errors.push(`"threads.coldStore.schedule" must be a non-empty string`);
    }
  }

  if (moduleName === "threads.archiveIdle") {
    if (moduleConfig.idleDays !== undefined && !isPositiveNumber(moduleConfig.idleDays)) {
      errors.push(`"threads.archiveIdle.idleDays" must be a positive number`);
    }
    if (
      moduleConfig.schedule !== undefined &&
      (typeof moduleConfig.schedule !== "string" || moduleConfig.schedule.trim() === "")
    ) {
      errors.push(`"threads.archiveIdle.schedule" must be a non-empty string`);
    }
    if (moduleConfig.archiveRootThreads !== undefined && typeof moduleConfig.archiveRootThreads !== "boolean") {
      errors.push(`"threads.archiveIdle.archiveRootThreads" must be a boolean`);
    }
    if (moduleConfig.archiveHiddenSubagents !== undefined) {
      if (!isPlainObject(moduleConfig.archiveHiddenSubagents)) {
        errors.push(`"threads.archiveIdle.archiveHiddenSubagents" must be an object`);
      } else {
        const subagents = moduleConfig.archiveHiddenSubagents;
        for (const key of Object.keys(subagents)) {
          if (!KNOWN_ARCHIVE_HIDDEN_SUBAGENT_KEYS.has(key)) {
            errors.push(
              `Unknown property in "threads.archiveIdle.archiveHiddenSubagents": "${key}"`,
            );
          }
        }
        if (subagents.enabled !== undefined && typeof subagents.enabled !== "boolean") {
          errors.push(`"threads.archiveIdle.archiveHiddenSubagents.enabled" must be a boolean`);
        }
        if (subagents.afterDays !== undefined && !isPositiveNumber(subagents.afterDays)) {
          errors.push(
            `"threads.archiveIdle.archiveHiddenSubagents.afterDays" must be a positive number`,
          );
        }
        if (subagents.origins !== undefined && !isStringArray(subagents.origins)) {
          errors.push(
            `"threads.archiveIdle.archiveHiddenSubagents.origins" must be an array of strings`,
          );
        }
      }
    }
  }

  if (moduleName === "git.copies") {
    if (moduleConfig.idleDays !== undefined && !isPositiveNumber(moduleConfig.idleDays)) {
      errors.push(`"git.copies.idleDays" must be a positive number`);
    }
    if (moduleConfig.projects !== undefined) {
      if (!isPlainObject(moduleConfig.projects)) {
        errors.push(`"git.copies.projects" must be an object`);
      } else {
        for (const [projectId, projectConfig] of Object.entries(moduleConfig.projects)) {
          if (!isPlainObject(projectConfig)) {
            errors.push(`"git.copies.projects.${projectId}" must be an object`);
            continue;
          }
          for (const key of Object.keys(projectConfig)) {
            if (!KNOWN_GIT_PROJECT_KEYS.has(key)) {
              errors.push(`Unknown property in "git.copies.projects.${projectId}": "${key}"`);
            }
          }
          if (
            projectConfig.baseBranch !== undefined &&
            typeof projectConfig.baseBranch !== "string"
          ) {
            errors.push(`"git.copies.projects.${projectId}.baseBranch" must be a string`);
          }
          if (
            projectConfig.protectedBranches !== undefined &&
            !isStringArray(projectConfig.protectedBranches)
          ) {
            errors.push(
              `"git.copies.projects.${projectId}.protectedBranches" must be an array of strings`,
            );
          }
          if (projectConfig.idleDays !== undefined && !isPositiveNumber(projectConfig.idleDays)) {
            errors.push(`"git.copies.projects.${projectId}.idleDays" must be a positive number`);
          }
        }
      }
    }
  }

  if (moduleName === "storage.native") {
    if (
      moduleConfig.deleteStorageOnArchive !== undefined &&
      typeof moduleConfig.deleteStorageOnArchive !== "boolean"
    ) {
      errors.push(`"storage.native.deleteStorageOnArchive" must be a boolean`);
    }
    if (
      moduleConfig.rescan !== undefined &&
      (typeof moduleConfig.rescan !== "string" || moduleConfig.rescan.trim() === "")
    ) {
      errors.push(`"storage.native.rescan" must be a non-empty string`);
    }
  }

  if (moduleName === "storage.heavyArtifacts") {
    if (moduleConfig.idleDays !== undefined && !isPositiveNumber(moduleConfig.idleDays)) {
      errors.push(`"storage.heavyArtifacts.idleDays" must be a positive number`);
    }
    if (moduleConfig.minFileMb !== undefined && !isPositiveNumber(moduleConfig.minFileMb)) {
      errors.push(`"storage.heavyArtifacts.minFileMb" must be a positive number`);
    }
    if (moduleConfig.directories !== undefined && !isStringArray(moduleConfig.directories)) {
      errors.push(`"storage.heavyArtifacts.directories" must be an array of strings`);
    }
    if (
      moduleConfig.fileExtensions !== undefined &&
      !isStringArray(moduleConfig.fileExtensions)
    ) {
      errors.push(`"storage.heavyArtifacts.fileExtensions" must be an array of strings`);
    }
  }

  if (moduleName === "host.tmp") {
    if (moduleConfig.ageDays !== undefined && !isPositiveNumber(moduleConfig.ageDays)) {
      errors.push(`"host.tmp.ageDays" must be a positive number`);
    }
    if (
      moduleConfig.protectedNames !== undefined &&
      !isStringArray(moduleConfig.protectedNames)
    ) {
      errors.push(`"host.tmp.protectedNames" must be an array of strings`);
    }
  }

  if (moduleName === "host.providerSessions") {
    if (moduleConfig.ageDays !== undefined && !isPositiveNumber(moduleConfig.ageDays)) {
      errors.push(`"host.providerSessions.ageDays" must be a positive number`);
    }
    if (moduleConfig.providers !== undefined && !isStringArray(moduleConfig.providers)) {
      errors.push(`"host.providerSessions.providers" must be an array of strings`);
    }
  }

  if (moduleName === "report.health") {
    if (
      moduleConfig.heavyThreadEvents !== undefined &&
      !isPositiveInteger(moduleConfig.heavyThreadEvents)
    ) {
      errors.push(`"report.health.heavyThreadEvents" must be a positive integer`);
    }
    if (
      moduleConfig.schedule !== undefined &&
      (typeof moduleConfig.schedule !== "string" || moduleConfig.schedule.trim() === "")
    ) {
      errors.push(`"report.health.schedule" must be a non-empty string`);
    }
  }
}

export interface ValidationResult {
  valid: boolean;
  config?: HousekeepingConfig;
  errors: string[];
}

export function validateConfig(raw: unknown): ValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["Configuration must be a JSON object"] };
  }

  const obj = raw as Record<string, unknown>;

  // Check top-level keys
  for (const key of Object.keys(obj)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      errors.push(`Unknown configuration property: "${key}"`);
    }
  }

  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    errors.push(`"enabled" must be a boolean`);
  }

  // Protect
  if (obj.protect !== undefined) {
    if (!obj.protect || typeof obj.protect !== "object" || Array.isArray(obj.protect)) {
      errors.push(`"protect" must be an object`);
    } else {
      const p = obj.protect as Record<string, unknown>;
      for (const k of Object.keys(p)) {
        if (!KNOWN_PROTECT_KEYS.has(k)) {
          errors.push(`Unknown property in "protect": "${k}"`);
        }
      }
      if (p.threads !== undefined && (!Array.isArray(p.threads) || p.threads.some((t) => typeof t !== "string"))) {
        errors.push(`"protect.threads" must be an array of strings`);
      }
      if (p.projects !== undefined && (!Array.isArray(p.projects) || p.projects.some((pr) => typeof pr !== "string"))) {
        errors.push(`"protect.projects" must be an array of strings`);
      }
      if (p.automationTargets !== undefined && typeof p.automationTargets !== "boolean") {
        errors.push(`"protect.automationTargets" must be a boolean`);
      }
      if (p.orchestratorRescue !== undefined && typeof p.orchestratorRescue !== "boolean") {
        errors.push(`"protect.orchestratorRescue" must be a boolean`);
      }
      if (
        p.orchestratorRescueColdStoreGraceDays !== undefined &&
        !isPositiveNumber(p.orchestratorRescueColdStoreGraceDays)
      ) {
        errors.push(`"protect.orchestratorRescueColdStoreGraceDays" must be a positive number`);
      }
    }
  }

  // BackupCheck
  if (obj.backupCheck !== undefined && obj.backupCheck !== null) {
    if (typeof obj.backupCheck !== "object" || Array.isArray(obj.backupCheck)) {
      errors.push(`"backupCheck" must be an object or null`);
    } else {
      const b = obj.backupCheck as Record<string, unknown>;
      for (const k of Object.keys(b)) {
        if (!KNOWN_BACKUP_CHECK_KEYS.has(k)) {
          errors.push(`Unknown property in "backupCheck": "${k}"`);
        }
      }
      if (b.enabled !== undefined && typeof b.enabled !== "boolean") {
        errors.push(`"backupCheck.enabled" must be a boolean`);
      }
      if (b.maxAgeHours !== undefined && (typeof b.maxAgeHours !== "number" || b.maxAgeHours <= 0)) {
        errors.push(`"backupCheck.maxAgeHours" must be a positive number`);
      }
      if (b.minFreeDiskGb !== undefined && (typeof b.minFreeDiskGb !== "number" || b.minFreeDiskGb < 0)) {
        errors.push(`"backupCheck.minFreeDiskGb" must be a non-negative number`);
      }
      if (b.service !== undefined && typeof b.service !== "string") {
        errors.push(`"backupCheck.service" must be a string`);
      }
      if (b.command !== undefined && typeof b.command !== "string") {
        errors.push(`"backupCheck.command" must be a string`);
      }
    }
  }

  // Modules
  if (obj.modules !== undefined) {
    if (!isPlainObject(obj.modules)) {
      errors.push(`"modules" must be an object`);
    } else {
      const modules = obj.modules;
      for (const moduleName of Object.keys(modules)) {
        if (!KNOWN_MODULE_NAMES.has(moduleName)) {
          errors.push(`Unknown module: "${moduleName}"`);
          continue;
        }
        const moduleConfig = modules[moduleName];
        if (!isPlainObject(moduleConfig)) {
          errors.push(`Module "${moduleName}" configuration must be an object`);
          continue;
        }
        validateModuleConfig(moduleName, moduleConfig, errors);
      }
    }
  }

  // Per-machine overrides use the same module schema. Machine identifiers
  // are external values, but module names and their properties are strict.
  if (obj.machines !== undefined) {
    if (!isPlainObject(obj.machines)) {
      errors.push(`"machines" must be an object`);
    } else {
      for (const [machineId, overrides] of Object.entries(obj.machines)) {
        if (!isPlainObject(overrides)) {
          errors.push(`"machines.${machineId}" must be an object`);
          continue;
        }
        for (const [moduleName, moduleConfig] of Object.entries(overrides)) {
          if (!KNOWN_MODULE_NAMES.has(moduleName)) {
            errors.push(`Unknown module in "machines.${machineId}": "${moduleName}"`);
            continue;
          }
          if (!isPlainObject(moduleConfig)) {
            errors.push(`"machines.${machineId}.${moduleName}" must be an object`);
            continue;
          }
          validateModuleConfig(moduleName, moduleConfig, errors);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  // Merge with default config
  const merged = mergeWithDefaults(obj);
  return { valid: true, config: merged, errors: [] };
}

export function mergeWithDefaults(raw: Record<string, unknown>): HousekeepingConfig {
  const protectRaw = (raw.protect ?? {}) as Record<string, unknown>;
  const backupCheckRaw = raw.backupCheck as Record<string, unknown> | null | undefined;
  const modulesRaw = (raw.modules ?? {}) as Record<string, Record<string, unknown>>;
  const machinesRaw = (raw.machines ?? {}) as Record<string, Partial<ModulesConfig>>;

  const backupCheck =
    backupCheckRaw === null
      ? null
      : {
          enabled: typeof backupCheckRaw?.enabled === "boolean" ? backupCheckRaw.enabled : DEFAULT_CONFIG.backupCheck?.enabled ?? true,
          maxAgeHours: typeof backupCheckRaw?.maxAgeHours === "number" ? backupCheckRaw.maxAgeHours : DEFAULT_CONFIG.backupCheck?.maxAgeHours ?? 26,
          minFreeDiskGb: typeof backupCheckRaw?.minFreeDiskGb === "number" ? backupCheckRaw.minFreeDiskGb : DEFAULT_CONFIG.backupCheck?.minFreeDiskGb ?? 5,
          service: typeof backupCheckRaw?.service === "string" ? backupCheckRaw.service : DEFAULT_CONFIG.backupCheck?.service,
          command: typeof backupCheckRaw?.command === "string" ? backupCheckRaw.command : DEFAULT_CONFIG.backupCheck?.command,
        };

  const getModule = <K extends keyof ModulesConfig>(name: K): ModulesConfig[K] => {
    const def = DEFAULT_CONFIG.modules[name];
    const user = modulesRaw[name];
    if (!user) return { ...def };
    if (name === "threads.archiveIdle") {
      const defArchive = def as ModulesConfig["threads.archiveIdle"];
      const userArchive = user as unknown as Partial<ModulesConfig["threads.archiveIdle"]>;
      return {
        ...defArchive,
        ...userArchive,
        // Only an explicit `true` enables archiving idle *hidden* root threads;
        // visible/unknown-visibility threads are never archived at any value (§6.2).
        archiveRootThreads: userArchive.archiveRootThreads === true,
        archiveHiddenSubagents: userArchive.archiveHiddenSubagents
          ? {
              enabled:
                typeof userArchive.archiveHiddenSubagents.enabled === "boolean"
                  ? userArchive.archiveHiddenSubagents.enabled
                  : defArchive.archiveHiddenSubagents?.enabled ?? false,
              afterDays:
                typeof userArchive.archiveHiddenSubagents.afterDays === "number"
                  ? userArchive.archiveHiddenSubagents.afterDays
                  : defArchive.archiveHiddenSubagents?.afterDays ?? 2,
              origins: Array.isArray(userArchive.archiveHiddenSubagents.origins)
                ? userArchive.archiveHiddenSubagents.origins
                : defArchive.archiveHiddenSubagents?.origins ?? [
                    "tasks",
                    "advisor",
                    "perspectives",
                    "catchup",
                    "live-call-spike",
                  ],
            }
          : defArchive.archiveHiddenSubagents,
      } as ModulesConfig[K];
    }
    if (name === "threads.coldStore") {
      const defCold = def as ModulesConfig["threads.coldStore"];
      const userCold = user as unknown as Partial<ModulesConfig["threads.coldStore"]>;
      return {
        ...defCold,
        ...userCold,
        perProject: userCold.perProject ? { ...userCold.perProject } : { ...defCold.perProject },
        coldDeleteAfterDays:
          userCold.coldDeleteAfterDays !== undefined
            ? userCold.coldDeleteAfterDays
            : defCold.coldDeleteAfterDays,
      } as ModulesConfig[K];
    }
    return { ...def, ...user } as ModulesConfig[K];
  };

  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_CONFIG.enabled,
    protect: {
      threads: Array.isArray(protectRaw.threads) ? (protectRaw.threads as string[]) : [...DEFAULT_CONFIG.protect.threads],
      projects: Array.isArray(protectRaw.projects) ? (protectRaw.projects as string[]) : [...DEFAULT_CONFIG.protect.projects],
      automationTargets:
        typeof protectRaw.automationTargets === "boolean" ? protectRaw.automationTargets : DEFAULT_CONFIG.protect.automationTargets,
      orchestratorRescue:
        typeof protectRaw.orchestratorRescue === "boolean" ? protectRaw.orchestratorRescue : DEFAULT_CONFIG.protect.orchestratorRescue,
      orchestratorRescueColdStoreGraceDays:
        typeof protectRaw.orchestratorRescueColdStoreGraceDays === "number"
          ? protectRaw.orchestratorRescueColdStoreGraceDays
          : DEFAULT_CONFIG.protect.orchestratorRescueColdStoreGraceDays ?? 7,
    },
    backupCheck,
    modules: {
      "threads.deleteArchived": getModule("threads.deleteArchived"),
      "threads.coldStore": getModule("threads.coldStore"),
      "threads.archiveIdle": getModule("threads.archiveIdle"),
      "git.copies": getModule("git.copies"),
      "storage.native": getModule("storage.native"),
      "storage.heavyArtifacts": getModule("storage.heavyArtifacts"),
      "host.tmp": getModule("host.tmp"),
      "host.providerSessions": getModule("host.providerSessions"),
      "report.health": getModule("report.health"),
    },
    machines: machinesRaw,
  };
}
