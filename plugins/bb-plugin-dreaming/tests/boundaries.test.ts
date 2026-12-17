import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FORBIDDEN_SYNC_FS = new Set([
  "readFileSync",
  "readdirSync",
  "lstatSync",
  "statSync",
  "existsSync",
]);

const FORBIDDEN_SQLITE_MODULES = new Set(["node:sqlite", "sqlite", "better-sqlite3"]);

interface BoundaryViolation {
  file: string;
  line: number;
  kind: string;
  detail: string;
}

function getStringLiteralText(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

/**
 * Inspects a TypeScript source file via the TypeScript compiler AST for:
 * 1. Forbidden synchronous FS calls (`readFileSync`, `readdirSync`, `lstatSync`, `statSync`, `existsSync`)
 * 2. Imports from other plugins (`bb-plugin-*`)
 * 3. Any runtime loading of `node:sqlite`, `sqlite`, or `better-sqlite3` via:
 *    - static `import` (except `import type`) or `export ... from` (except `export type`)
 *    - `require(...)`
 *    - dynamic `import(...)`
 *    - `process.getBuiltinModule(...)`
 *    - calls to a function returned by `createRequire(...)`
 */
export function scanSourceBoundaries(filePath: string, sourceText: string): BoundaryViolation[] {
  const scriptKind = filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKind);
  const violations: BoundaryViolation[] = [];
  const createRequireVars = new Set<string>();
  const isUiFile = filePath.endsWith("app.tsx") || filePath.includes(`${path.sep}ui${path.sep}`);

  const addViolation = (node: ts.Node, kind: string, detail: string) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push({ file: filePath, line: pos.line + 1, kind, detail });
  };

  // First pass: identify identifiers bound to createRequire(...)
  function collectCreateRequireVars(node: ts.Node): void {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const callee = node.initializer.expression;
      const isCreateReq =
        (ts.isIdentifier(callee) && callee.text === "createRequire") ||
        (ts.isPropertyAccessExpression(callee) && callee.name.text === "createRequire");
      if (isCreateReq) {
        createRequireVars.add(node.name.text);
      }
    }
    ts.forEachChild(node, collectCreateRequireVars);
  }
  collectCreateRequireVars(sf);

  function checkSpecifier(node: ts.Node, spec: string, isTypeOnly: boolean): void {
    if (spec.includes("bb-plugin-")) {
      addViolation(node, "cross-plugin-import", spec);
    }
    if (!isTypeOnly && FORBIDDEN_SQLITE_MODULES.has(spec)) {
      addViolation(node, "sqlite-driver-load", spec);
    }
  }

  function visit(node: ts.Node): void {
    // Static import declaration
    if (ts.isImportDeclaration(node)) {
      const spec = getStringLiteralText(node.moduleSpecifier);
      const isTypeOnly = Boolean(
        node.importClause &&
          (node.importClause.isTypeOnly ||
            (node.importClause.name === undefined &&
              node.importClause.namedBindings &&
              ts.isNamedImports(node.importClause.namedBindings) &&
              node.importClause.namedBindings.elements.length > 0 &&
              node.importClause.namedBindings.elements.every((el) => el.isTypeOnly))),
      );
      if (spec) checkSpecifier(node, spec, isTypeOnly);
    }

    // Re-export declaration: export ... from "..."
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const spec = getStringLiteralText(node.moduleSpecifier);
      const isTypeOnly = Boolean(node.isTypeOnly);
      if (spec) checkSpecifier(node, spec, isTypeOnly);
    }

    // Call expressions: require(), import(), process.getBuiltinModule(), createRequire()(), sync FS
    if (ts.isCallExpression(node)) {
      const expr = node.expression;

      // Dynamic import("...")
      if (expr.kind === ts.SyntaxKind.ImportKeyword) {
        const arg0 = getStringLiteralText(node.arguments[0]);
        if (arg0) checkSpecifier(node, arg0, false);
      }

      // Direct require("...") or req("...") from createRequire
      if (ts.isIdentifier(expr)) {
        if (expr.text === "require" || createRequireVars.has(expr.text)) {
          const arg0 = getStringLiteralText(node.arguments[0]);
          if (arg0) checkSpecifier(node, arg0, false);
        }
        if (FORBIDDEN_SYNC_FS.has(expr.text)) {
          addViolation(node, "sync-fs", expr.text);
        }
      }

      // Immediate createRequire(...)("...")
      if (ts.isCallExpression(expr)) {
        const innerCallee = expr.expression;
        const isCreateReq =
          (ts.isIdentifier(innerCallee) && innerCallee.text === "createRequire") ||
          (ts.isPropertyAccessExpression(innerCallee) && innerCallee.name.text === "createRequire");
        if (isCreateReq) {
          const arg0 = getStringLiteralText(node.arguments[0]);
          if (arg0) checkSpecifier(node, arg0, false);
        }
      }

      // Property access calls: fs.readFileSync(), process.getBuiltinModule("node:sqlite")
      if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        if (FORBIDDEN_SYNC_FS.has(prop)) {
          addViolation(node, "sync-fs", prop);
        }
        if (prop === "getBuiltinModule") {
          const arg0 = getStringLiteralText(node.arguments[0]);
          if (arg0) checkSpecifier(node, arg0, false);
        }
      }
    }

    // Import of sync FS identifiers from node:fs or direct useRpc in UI (§14.1)
    if (ts.isImportSpecifier(node)) {
      const importedName = node.propertyName?.text ?? node.name.text;
      if (FORBIDDEN_SYNC_FS.has(importedName)) {
        addViolation(node, "sync-fs", importedName);
      }
      if (isUiFile && importedName === "useRpc") {
        addViolation(node, "direct-useRpc-in-ui", importedName);
      }
    }

    if (isUiFile && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "useRpc") {
      addViolation(node, "direct-useRpc-in-ui", "useRpc()");
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...(await listTsFiles(full)));
    } else if (e.isFile() && (e.name.endsWith(".ts") || e.name.endsWith(".tsx"))) {
      out.push(full);
    }
  }
  return out;
}

test("D1/D7/D9 boundaries: server.ts, app.tsx, and src/** have no sync FS, cross-plugin imports, SQLite driver loads, or direct useRpc in UI", async () => {
  const files = [
    path.join(PLUGIN_ROOT, "server.ts"),
    path.join(PLUGIN_ROOT, "app.tsx"),
    ...(await listTsFiles(path.join(PLUGIN_ROOT, "src"))),
  ];

  const allViolations: BoundaryViolation[] = [];
  for (const f of files) {
    const src = await readFile(f, "utf8");
    allViolations.push(...scanSourceBoundaries(f, src));
  }

  assert.deepEqual(allViolations, [], `Boundary violations found: ${JSON.stringify(allViolations, null, 2)}`);
});

test("D1 boundaries AST verifier: allows import type and string literal, catches real SQLite loads", () => {
  const allowedSource = `
    import type Database from "better-sqlite3";
    export type DbHandle = Database.Database;
    export const WORKER_SCRIPT = 'const { DatabaseSync } = require("node:sqlite");';
  `;
  assert.deepEqual(scanSourceBoundaries("src/allowed.ts", allowedSource), []);

  const cases: Array<{ name: string; code: string }> = [
    { name: "require node:sqlite", code: `const s = require("node:sqlite");` },
    { name: "static import better-sqlite3", code: `import Database from "better-sqlite3";` },
    { name: "re-export sqlite", code: `export { DatabaseSync } from "node:sqlite";` },
    { name: "dynamic import sqlite", code: `const mod = await import("sqlite");` },
    { name: "process.getBuiltinModule", code: `const s = process.getBuiltinModule("node:sqlite");` },
    {
      name: "createRequire var",
      code: `import { createRequire } from "node:module"; const req = createRequire(import.meta.url); req("node:sqlite");`,
    },
    { name: "sync fs", code: `import { readFileSync } from "node:fs"; readFileSync("/tmp/a");` },
  ];

  for (const tc of cases) {
    const v = scanSourceBoundaries("src/fixture.ts", tc.code);
    assert.ok(v.length > 0, `Expected violation for case: ${tc.name}`);
  }
});
