import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.WEB_GEMINI_STATE_DIR) {
  process.env.WEB_GEMINI_STATE_DIR = mkdtempSync(join(tmpdir(), "web-gemini-isolated-state-"));
}

export const server = await import("../../acp-server.mjs");
