import type { HousekeepingConfig, ModulesConfig, ModuleMode } from "./types.js";

export const DEFAULT_CONFIG: HousekeepingConfig = {
  enabled: false,
  protect: {
    threads: [],
    projects: [],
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
      mode: "report",
      afterDays: 14,
      perProject: {},
      maxPerRun: 50,
      schedule: "0 * * * *",
    },
    "threads.archiveIdle": {
      enabled: false,
      afterDays: 30,
      schedule: "0 2 * * *",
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
const KNOWN_PROTECT_KEYS = new Set(["threads", "projects", "automationTargets", "orchestratorRescue"]);
const KNOWN_BACKUP_CHECK_KEYS = new Set(["enabled", "maxAgeHours", "minFreeDiskGb", "service", "command"]);
const KNOWN_MODULE_NAMES = new Set([
  "threads.deleteArchived",
  "threads.archiveIdle",
  "git.copies",
  "storage.native",
  "storage.heavyArtifacts",
  "host.tmp",
  "host.providerSessions",
  "report.health",
]);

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
    if (!obj.modules || typeof obj.modules !== "object" || Array.isArray(obj.modules)) {
      errors.push(`"modules" must be an object`);
    } else {
      const m = obj.modules as Record<string, unknown>;
      for (const modName of Object.keys(m)) {
        if (!KNOWN_MODULE_NAMES.has(modName)) {
          errors.push(`Unknown module: "${modName}"`);
          continue;
        }
        const modCfg = m[modName];
        if (!modCfg || typeof modCfg !== "object" || Array.isArray(modCfg)) {
          errors.push(`Module "${modName}" configuration must be an object`);
          continue;
        }
        const mc = modCfg as Record<string, unknown>;
        if (mc.enabled !== undefined && typeof mc.enabled !== "boolean") {
          errors.push(`"${modName}.enabled" must be a boolean`);
        }
        if (mc.mode !== undefined && mc.mode !== "report" && mc.mode !== "apply") {
          errors.push(`"${modName}.mode" must be "report" or "apply"`);
        }
        if (modName === "threads.deleteArchived") {
          if (mc.hiddenAfterDays !== undefined && (typeof mc.hiddenAfterDays !== "number" || mc.hiddenAfterDays <= 0)) {
            errors.push(`"threads.deleteArchived.hiddenAfterDays" must be a positive number`);
          }
        }
        if (modName === "threads.archiveIdle") {
          if (mc.archiveHiddenSubagents !== undefined) {
            if (!mc.archiveHiddenSubagents || typeof mc.archiveHiddenSubagents !== "object" || Array.isArray(mc.archiveHiddenSubagents)) {
              errors.push(`"threads.archiveIdle.archiveHiddenSubagents" must be an object`);
            } else {
              const sub = mc.archiveHiddenSubagents as Record<string, unknown>;
              if (sub.enabled !== undefined && typeof sub.enabled !== "boolean") {
                errors.push(`"threads.archiveIdle.archiveHiddenSubagents.enabled" must be a boolean`);
              }
              if (sub.afterDays !== undefined && (typeof sub.afterDays !== "number" || sub.afterDays <= 0)) {
                errors.push(`"threads.archiveIdle.archiveHiddenSubagents.afterDays" must be a positive number`);
              }
              if (sub.origins !== undefined && (!Array.isArray(sub.origins) || sub.origins.some((o) => typeof o !== "string"))) {
                errors.push(`"threads.archiveIdle.archiveHiddenSubagents.origins" must be an array of strings`);
              }
            }
          }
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
    },
    backupCheck,
    modules: {
      "threads.deleteArchived": getModule("threads.deleteArchived"),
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
