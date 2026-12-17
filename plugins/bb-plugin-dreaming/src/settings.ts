import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { PluginSettingDescriptor } from "@get-bb/plugin-sdk";
import { isContractPath } from "./path-guard.js";

export type ApplyMode = "smart-auto" | "full-auto" | "manual";

export const APPLY_MODES: readonly ApplyMode[] = ["smart-auto", "full-auto", "manual"] as const;

export interface DreamingSettings {
  scheduleEnabled: boolean;
  applyMode: ApplyMode;
  projectIds: string[];
  knowledgeRootsRaw: string[];
  dreamsExportPath: string;
  synthProviderId: string;
  synthModel: string;
  synthReasoningLevel: string;
  synthServiceTier: string;
  synthTimeoutMinutes: number;
  promptBudgetTokens: number;
  minScore: number;
  timeGateHours: number;
  activityMinThreads: number;
  activityMinDays: number;
  quietMinutes: number;
  windowStart: string;
  windowEnd: string;
  scanClaudeMemory: boolean;
  claudeMemoryRoots: string[];
}

export interface SettingIssue {
  key: string;
  message: string;
}

export interface ParsedSettingsResult {
  settings: DreamingSettings;
  issues: SettingIssue[];
}

export const DEFAULT_RAW_SETTINGS = {
  scheduleEnabled: false,
  applyMode: "smart-auto" as ApplyMode,
  projectIds: "",
  knowledgeRoots: "",
  dreamsExportPath: "",
  synthProviderId: "agy",
  synthModel: "gemini-4-neon",
  synthReasoningLevel: "high",
  synthServiceTier: "default",
  synthTimeoutMinutes: 30,
  promptBudgetTokens: 900_000,
  minScore: 55,
  timeGateHours: 48,
  activityMinThreads: 5,
  activityMinDays: 2,
  quietMinutes: 30,
  windowStart: "02:00",
  windowEnd: "06:00",
  scanClaudeMemory: false,
  claudeMemoryRoots: "",
} as const;

export const DREAMING_SETTINGS_DESCRIPTORS = {
  scheduleEnabled: {
    type: "boolean",
    label: "Enable scheduled dreaming",
    description: "Run consolidation automatically when all 3 gates open (ships off by default).",
    default: DEFAULT_RAW_SETTINGS.scheduleEnabled,
  },
  applyMode: {
    type: "select",
    label: "Apply mode",
    description: "Controls automatic application of safe proposals at the end of a full run.",
    options: ["smart-auto", "full-auto", "manual"],
    experimental_optionLabels: {
      "smart-auto": "Smart auto (non-pinned memory)",
      "full-auto": "Full auto (non-pinned memory + KB)",
      manual: "Manual (review everything in inbox)",
    },
    default: DEFAULT_RAW_SETTINGS.applyMode,
  },
  projectIds: {
    type: "string",
    label: "Project IDs for schedule",
    description: "One projectId per line. Empty means all projects.",
    experimental_multiline: true,
    default: DEFAULT_RAW_SETTINGS.projectIds,
  },
  knowledgeRoots: {
    type: "string",
    label: "Knowledge base roots",
    description: "Absolute paths to knowledge base directories, one per line (e.g. /srv/knowledge-base).",
    experimental_multiline: true,
    default: DEFAULT_RAW_SETTINGS.knowledgeRoots,
  },
  dreamsExportPath: {
    type: "string",
    label: "DREAMS.md export path",
    description: "Absolute path to DREAMS.md inside one of the knowledge roots. Empty disables export.",
    default: DEFAULT_RAW_SETTINGS.dreamsExportPath,
  },
  synthProviderId: {
    type: "string",
    label: "Synthesis provider ID",
    description: "Provider ID used for Stage 2 semantic synthesis.",
    default: DEFAULT_RAW_SETTINGS.synthProviderId,
  },
  synthModel: {
    type: "string",
    label: "Synthesis model",
    description: "Model ID used for Stage 2 semantic synthesis.",
    default: DEFAULT_RAW_SETTINGS.synthModel,
  },
  synthReasoningLevel: {
    type: "string",
    label: "Synthesis reasoning level",
    description: "Reasoning level for the synthesis model.",
    default: DEFAULT_RAW_SETTINGS.synthReasoningLevel,
  },
  synthServiceTier: {
    type: "string",
    label: "Synthesis service tier",
    description: "Service tier for the synthesis model.",
    default: DEFAULT_RAW_SETTINGS.synthServiceTier,
  },
  synthTimeoutMinutes: {
    type: "number",
    label: "Synthesis timeout (minutes)",
    description: "Maximum wait time for the synthesis thread (5..120).",
    default: DEFAULT_RAW_SETTINGS.synthTimeoutMinutes,
  },
  promptBudgetTokens: {
    type: "number",
    label: "Prompt token budget",
    description: "Token budget for Stage 2 prompt assembly (100000..950000).",
    default: DEFAULT_RAW_SETTINGS.promptBudgetTokens,
  },
  minScore: {
    type: "number",
    label: "Minimum proposal score",
    description: "Proposals scoring below this threshold (0..100) are dropped.",
    default: DEFAULT_RAW_SETTINGS.minScore,
  },
  timeGateHours: {
    type: "number",
    label: "Time gate (hours)",
    description: "Minimum hours since the last successful full run.",
    default: DEFAULT_RAW_SETTINGS.timeGateHours,
  },
  activityMinThreads: {
    type: "number",
    label: "Activity gate: min threads",
    description: "Minimum new threads required since the last successful full run.",
    default: DEFAULT_RAW_SETTINGS.activityMinThreads,
  },
  activityMinDays: {
    type: "number",
    label: "Activity gate: min distinct days",
    description: "Minimum distinct local calendar days with new threads.",
    default: DEFAULT_RAW_SETTINGS.activityMinDays,
  },
  quietMinutes: {
    type: "number",
    label: "Quiet gate (minutes)",
    description: "Minimum idle minutes since last project thread activity.",
    default: DEFAULT_RAW_SETTINGS.quietMinutes,
  },
  windowStart: {
    type: "string",
    label: "Window start (HH:MM)",
    description: "Local server time when the scheduled window starts.",
    default: DEFAULT_RAW_SETTINGS.windowStart,
  },
  windowEnd: {
    type: "string",
    label: "Window end (HH:MM)",
    description: "Local server time when the scheduled window ends (exclusive).",
    default: DEFAULT_RAW_SETTINGS.windowEnd,
  },
  scanClaudeMemory: {
    type: "boolean",
    label: "Scan orphan .claude memory files",
    description: "Read-only scan of .claude/**/memory/*.md for unimported notes.",
    default: DEFAULT_RAW_SETTINGS.scanClaudeMemory,
  },
  claudeMemoryRoots: {
    type: "string",
    label: "Additional .claude memory roots",
    description: "Extra directories to scan when scanClaudeMemory is enabled, one per line.",
    experimental_multiline: true,
    default: DEFAULT_RAW_SETTINGS.claudeMemoryRoots,
  },
} as const satisfies Record<string, PluginSettingDescriptor>;

/**
 * Splits a multiline string setting: trims whitespace, drops empty lines and
 * lines starting with `#`, and removes duplicates preserving order (§2).
 */
export function parseLines(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseClockMinutes(hhmm: string): number | null {
  const match = HHMM_RE.exec(hhmm.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function readBoolean(
  raw: Record<string, unknown>,
  key: string,
  fallback: boolean,
  issues: SettingIssue[],
): boolean {
  const val = raw[key];
  if (val === undefined) return fallback;
  if (typeof val === "boolean") return val;
  issues.push({ key, message: `Expected boolean for ${key}` });
  return fallback;
}

function readString(
  raw: Record<string, unknown>,
  key: string,
  fallback: string,
  issues: SettingIssue[],
  opts?: { nonEmpty?: boolean },
): string {
  const val = raw[key];
  if (val === undefined) return fallback;
  if (typeof val !== "string") {
    issues.push({ key, message: `Expected string for ${key}` });
    return fallback;
  }
  const trimmed = val.trim();
  if (opts?.nonEmpty && trimmed.length === 0) {
    issues.push({ key, message: `${key} must not be empty` });
    return fallback;
  }
  return trimmed;
}

function readNumber(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  issues: SettingIssue[],
  bounds: { min: number; max: number; integer?: boolean },
): number {
  const val = raw[key];
  if (val === undefined) return fallback;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    issues.push({ key, message: `Expected finite number for ${key}` });
    return fallback;
  }
  if (bounds.integer && !Number.isInteger(val)) {
    issues.push({ key, message: `Expected integer for ${key}` });
    return fallback;
  }
  if (val < bounds.min || val > bounds.max) {
    issues.push({ key, message: `${key} must be between ${bounds.min} and ${bounds.max}` });
    return fallback;
  }
  return val;
}

export function parseDreamingSettings(raw: Record<string, unknown>): ParsedSettingsResult {
  const issues: SettingIssue[] = [];

  const scheduleEnabled = readBoolean(raw, "scheduleEnabled", DEFAULT_RAW_SETTINGS.scheduleEnabled, issues);

  let applyMode: ApplyMode = DEFAULT_RAW_SETTINGS.applyMode;
  if (raw.applyMode !== undefined) {
    if (typeof raw.applyMode === "string" && (APPLY_MODES as readonly string[]).includes(raw.applyMode)) {
      applyMode = raw.applyMode as ApplyMode;
    } else {
      issues.push({ key: "applyMode", message: `Invalid applyMode: ${String(raw.applyMode)}` });
    }
  }

  const projectIdsStr = readString(raw, "projectIds", DEFAULT_RAW_SETTINGS.projectIds, issues);
  const knowledgeRootsStr = readString(raw, "knowledgeRoots", DEFAULT_RAW_SETTINGS.knowledgeRoots, issues);
  const dreamsExportPath = readString(raw, "dreamsExportPath", DEFAULT_RAW_SETTINGS.dreamsExportPath, issues);
  const synthProviderId = readString(raw, "synthProviderId", DEFAULT_RAW_SETTINGS.synthProviderId, issues, { nonEmpty: true });
  const synthModel = readString(raw, "synthModel", DEFAULT_RAW_SETTINGS.synthModel, issues, { nonEmpty: true });
  const synthReasoningLevel = readString(raw, "synthReasoningLevel", DEFAULT_RAW_SETTINGS.synthReasoningLevel, issues);
  const synthServiceTier = readString(raw, "synthServiceTier", DEFAULT_RAW_SETTINGS.synthServiceTier, issues);

  const synthTimeoutMinutes = readNumber(raw, "synthTimeoutMinutes", DEFAULT_RAW_SETTINGS.synthTimeoutMinutes, issues, {
    min: 5,
    max: 120,
  });
  const promptBudgetTokens = readNumber(raw, "promptBudgetTokens", DEFAULT_RAW_SETTINGS.promptBudgetTokens, issues, {
    min: 100_000,
    max: 950_000,
    integer: true,
  });
  const minScore = readNumber(raw, "minScore", DEFAULT_RAW_SETTINGS.minScore, issues, {
    min: 0,
    max: 100,
    integer: true,
  });
  const timeGateHours = readNumber(raw, "timeGateHours", DEFAULT_RAW_SETTINGS.timeGateHours, issues, {
    min: 0.01,
    max: 8760,
  });
  const activityMinThreads = readNumber(raw, "activityMinThreads", DEFAULT_RAW_SETTINGS.activityMinThreads, issues, {
    min: 0,
    max: 10_000,
    integer: true,
  });
  const activityMinDays = readNumber(raw, "activityMinDays", DEFAULT_RAW_SETTINGS.activityMinDays, issues, {
    min: 0,
    max: 365,
    integer: true,
  });
  const quietMinutes = readNumber(raw, "quietMinutes", DEFAULT_RAW_SETTINGS.quietMinutes, issues, {
    min: 0,
    max: 10_080,
  });

  let windowStart = readString(raw, "windowStart", DEFAULT_RAW_SETTINGS.windowStart, issues);
  if (parseClockMinutes(windowStart) === null) {
    issues.push({ key: "windowStart", message: `Invalid HH:MM for windowStart: ${windowStart}` });
    windowStart = DEFAULT_RAW_SETTINGS.windowStart;
  }

  let windowEnd = readString(raw, "windowEnd", DEFAULT_RAW_SETTINGS.windowEnd, issues);
  if (parseClockMinutes(windowEnd) === null) {
    issues.push({ key: "windowEnd", message: `Invalid HH:MM for windowEnd: ${windowEnd}` });
    windowEnd = DEFAULT_RAW_SETTINGS.windowEnd;
  }

  const scanClaudeMemory = readBoolean(raw, "scanClaudeMemory", DEFAULT_RAW_SETTINGS.scanClaudeMemory, issues);
  const claudeMemoryRootsStr = readString(raw, "claudeMemoryRoots", DEFAULT_RAW_SETTINGS.claudeMemoryRoots, issues);

  return {
    settings: {
      scheduleEnabled,
      applyMode,
      projectIds: parseLines(projectIdsStr),
      knowledgeRootsRaw: parseLines(knowledgeRootsStr),
      dreamsExportPath,
      synthProviderId,
      synthModel,
      synthReasoningLevel,
      synthServiceTier,
      synthTimeoutMinutes,
      promptBudgetTokens,
      minScore,
      timeGateHours,
      activityMinThreads,
      activityMinDays,
      quietMinutes,
      windowStart,
      windowEnd,
      scanClaudeMemory,
      claudeMemoryRoots: parseLines(claudeMemoryRootsStr),
    },
    issues,
  };
}

export interface ResolvedKnowledgeRoots {
  accepted: string[];
  rejected: Array<{ root: string; reason: string }>;
}

/**
 * Validates configured knowledge roots (§2, §10 p.4):
 * absolute path, exists, is a directory (not a symlink), and does not fall under Path Guard.
 */
export async function resolveKnowledgeRoots(rawRoots: readonly string[]): Promise<ResolvedKnowledgeRoots> {
  const accepted: string[] = [];
  const rejected: Array<{ root: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const rawRoot of rawRoots) {
    if (!path.isAbsolute(rawRoot)) {
      rejected.push({ root: rawRoot, reason: "not-absolute" });
      continue;
    }
    try {
      const st = await lstat(rawRoot);
      if (st.isSymbolicLink()) {
        rejected.push({ root: rawRoot, reason: "symlink" });
        continue;
      }
      if (!st.isDirectory()) {
        rejected.push({ root: rawRoot, reason: "not-directory" });
        continue;
      }
      const real = await realpath(rawRoot);
      if (isContractPath(real) || isContractPath(rawRoot)) {
        rejected.push({ root: rawRoot, reason: "contract-path" });
        continue;
      }
      if (!seen.has(real)) {
        seen.add(real);
        accepted.push(real);
      }
    } catch {
      rejected.push({ root: rawRoot, reason: "missing-or-unreadable" });
    }
  }

  return { accepted, rejected };
}
