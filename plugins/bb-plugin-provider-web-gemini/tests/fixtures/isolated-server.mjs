import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.WEB_GEMINI_STATE_DIR) {
  const dir = mkdtempSync(join(tmpdir(), "web-gemini-isolated-state-"));
  process.env.WEB_GEMINI_STATE_DIR = dir;
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}

export const server = await import("../../acp-server.mjs");
