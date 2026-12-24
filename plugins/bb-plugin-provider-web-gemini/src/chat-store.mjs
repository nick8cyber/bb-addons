// History and settings of ordinary chats. A provider restart or a closed AI Studio tab
// loses the web conversation; the next message then starts a new one from this record.
// Task turns keep their own journal (turn-journal.mjs).
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSION = 1;
export const MAX_HISTORY_BYTES = 400_000;
const RETENTION_MS = 30 * 86_400_000;
const MAX_CHATS = 300;

const chatDir = (stateDir) => join(stateDir, "chats");
const chatFile = (stateDir, sessionId) =>
  join(chatDir(stateDir), createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 32) + ".json");
const size = (message) => Buffer.byteLength(message.text);

// The newest messages that fit; the newest one always stays.
export function trimHistory(messages, limit = MAX_HISTORY_BYTES) {
  let total = 0;
  let from = messages.length;
  while (from > 0 && (from === messages.length || total + size(messages[from - 1]) <= limit)) {
    total += size(messages[--from]);
  }
  return messages.slice(from);
}

export function saveChat(stateDir, sessionId, fields) {
  const file = chatFile(stateDir, sessionId);
  const tmp = `${file}.${process.pid}.tmp`;
  mkdirSync(chatDir(stateDir), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, JSON.stringify({ ...fields, version: VERSION, sessionId, updatedAt: Date.now() }), { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function loadChat(stateDir, sessionId, owner) {
  let record;
  try { record = JSON.parse(readFileSync(chatFile(stateDir, sessionId), "utf8")); } catch { return null; }
  const valid = record?.version === VERSION && record.sessionId === sessionId && Array.isArray(record.messages) &&
    ["site", "threadId", "cwd"].every((key) => (record[key] ?? null) === (owner[key] ?? null));
  return valid ? record : null;
}

export function historyText(messages) {
  return messages.map(({ role, text }) => `=== ${role === "user" ? "Пользователь / User" : "Ассистент / Assistant"} ===\n${text}`).join("\n\n");
}

export function pruneChats(stateDir, now = Date.now()) {
  let files;
  try {
    files = readdirSync(chatDir(stateDir)).map((name) => {
      const path = join(chatDir(stateDir), name);
      return { path, mtime: statSync(path).mtimeMs };
    });
  } catch { return; }
  files.sort((a, b) => b.mtime - a.mtime);
  for (const [i, { path, mtime }] of files.entries()) {
    if (i >= MAX_CHATS || now - mtime > RETENTION_MS) rmSync(path, { force: true });
  }
}
