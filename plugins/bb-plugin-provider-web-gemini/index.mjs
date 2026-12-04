import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function bundledServer() {
  const adjacent = path.join(__dirname, "acp-server.mjs");
  return fs.existsSync(adjacent) ? adjacent : path.resolve(__dirname, "..", "acp-server.mjs");
}

export function resolveServerScript({ requireFiles = [], requireWriteSupport = false } = {}) {
  const bundled = bundledServer();
  if (process.env.WEB_GEMINI_USE_BUNDLED === "1" || process.env.ARGON_USE_BUNDLED === "1") {
    return bundled;
  }
  const required = requireWriteSupport ? [...requireFiles, "src/worktree-writer.mjs"] : requireFiles;
  const candidates = [
    process.env.WEB_GEMINI_DIR || process.env.ARGON_DIR,
    path.join(os.homedir(), ".local/share/web-gemini"),
    path.join(os.homedir(), ".local/share/argon-gemini"),
  ];
  for (const dir of candidates.filter(Boolean)) {
    const script = path.join(dir, "acp-server.mjs");
    if (fs.existsSync(script) && required.every((file) => fs.existsSync(path.join(dir, file)))) return script;
  }
  return bundled;
}

export default function plugin(bb) {
  const scriptPath = resolveServerScript();
  // Both permissions on a BB thread must share the same journal protocol,
  // including after a restart with a lower launch ceiling.
  const boundScript = resolveServerScript({ requireWriteSupport: true });
  let orchestratorDataDir;
  try {
    const dataDir = bb?.server?.experimental_dataDir;
    if (dataDir && typeof dataDir === "string") {
      orchestratorDataDir = path.join(dataDir, "plugins", "orchestrator");
    }
  } catch {
    // при исключении переменную не задавать (дальше шаги 2–3)
  }
  const launchEnv = orchestratorDataDir ? { WEB_GEMINI_ORCHESTRATOR_DATA_DIR: orchestratorDataDir } : {};
  for (const [id, displayName, badgeLabel, siteEnv] of [
    ["acp-web-gemini", "Gemini (Web)", "Gemini", {}],
    ["acp-argon", "Gemini (Argon)", "Argon", {}],
    // The Studio transport requires a windowed account browser.
    ["acp-web-gemini-aistudio", "Gemini (AI Studio)", "AI Studio", {
      WEB_GEMINI_SITE: "aistudio",
      WEB_GEMINI_HEADLESS: "xvfb",
    }],
  ]) {
    const studio = siteEnv.WEB_GEMINI_SITE === "aistudio";
    const studioScript = studio ? resolveServerScript({ requireFiles: ["src/aistudio-driver.js"] }) : null;
    const acpLaunchSpec = {
      displayName,
      command: process.execPath,
      args: [studioScript ?? scriptPath],
      env: { ...launchEnv, ...siteEnv },
      permissionCli: {
        insertAfterArgs: 1,
        full: ["--session-access=read-only"],
        workspaceWrite: [studio ? "--session-access=read-only" : "--session-access=write"],
      },
    };
    bb.providers.register({
      id, displayName, badgeLabel, byok: false,
      composerActions: [],
      capabilities: {
        supportsCancel: true,
        supportsStreaming: true,
        supportsServiceTier: false,
        supportsNativeUserQuestion: false,
        supportsManualCompaction: false,
        supportsThreadArchive: false,
        supportsThreadRename: false,
        fork: "none",
        reasoningLevels: ["low", "medium", "high"],
        permissionModes: studio ? ["full"] : ["full", "accept-edits"],
        defaultPermissionMode: "full",
      },
      experimental_bridgeOptions: { acpDialect: "generic", acpLaunchSpec },
      deriveProviderOptions: ({ threadId }) => threadId ? {
        acpLaunchSpec: { ...acpLaunchSpec, env: { ...acpLaunchSpec.env }, args: [studioScript ?? boundScript, "--bb-thread-id=" + threadId] },
      } : {},
    });
  }
}
