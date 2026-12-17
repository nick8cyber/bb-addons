import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const JSX_SPY_URL = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "jsx-spy-runtime.mjs"),
).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        const stem = specifier.slice(0, -3);
        try {
          return nextResolve(`${stem}.ts`, context);
        } catch {
          return nextResolve(`${stem}.tsx`, context);
        }
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file://") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      const instrumented = transpiled.outputText.replaceAll(
        '"react/jsx-runtime"',
        JSON.stringify(JSX_SPY_URL),
      );
      return {
        format: "module",
        source: instrumented,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
