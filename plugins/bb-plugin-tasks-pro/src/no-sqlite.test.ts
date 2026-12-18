import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listAttachmentsOutput } from "./tasks-contract";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SELF_PATH = resolve(fileURLToPath(import.meta.url));

const FORBIDDEN_PATTERNS = [
  "better-sqlite3",
  "node:sqlite",
  "DatabaseSync",
  "experimental_dataDir",
  "plugins/tasks/data.db",
] as const;

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

describe("T1 static regression: no SQLite drivers or direct tasks DB access", () => {
  it("contains zero forbidden SQLite/dataDir references across plugin sources and package.json", () => {
    const targets = [
      join(PLUGIN_ROOT, "server.ts"),
      join(PLUGIN_ROOT, "app.tsx"),
      join(PLUGIN_ROOT, "package.json"),
      ...collectSourceFiles(join(PLUGIN_ROOT, "src")),
    ].filter((filePath) => resolve(filePath) !== SELF_PATH);

    expect(targets.length).toBeGreaterThan(5);

    const violations: string[] = [];
    for (const filePath of targets) {
      const content = readFileSync(filePath, "utf8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (content.includes(pattern)) {
          violations.push(`${relative(PLUGIN_ROOT, filePath)} contains "${pattern}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("package.json declares neither better-sqlite3 nor @types/better-sqlite3", () => {
    const pkg = JSON.parse(
      readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"),
    ) as Record<string, Record<string, string> | undefined>;
    for (const section of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = pkg[section] ?? {};
      expect(deps).not.toHaveProperty("better-sqlite3");
      expect(deps).not.toHaveProperty("@types/better-sqlite3");
    }
  });

  it("listAttachmentsOutput is non-strict and accepts extra upstream fields", () => {
    const parsed = listAttachmentsOutput.parse({
      attachments: [
        {
          id: "att_1",
          taskId: "task_1",
          fileName: "report.png",
          mime: "image/png",
          sizeBytes: 1234,
        },
        { id: "att_2", extraField: true },
      ],
      total: 2,
    });
    expect(parsed).toEqual({
      attachments: [{ id: "att_1" }, { id: "att_2" }],
    });

    expect(() =>
      listAttachmentsOutput.parse({ attachments: [{ missingId: true }] }),
    ).toThrow();
  });
});
