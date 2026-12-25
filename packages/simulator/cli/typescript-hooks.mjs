// Teaches Node's module loader the repository's `./x.js` -> `./x.ts` import convention and compiles
// its TypeScript, including syntax Node's strip-only mode does not support. Importing this module
// registers the hooks; the clockgrove executable and the Wave 1 long-run qualifier run the sources
// this way. The lists of feature modules, which no checkout holds, are written first.
import "../../../scripts/feature-lists.mjs";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { writeSourceLists } from "../../../scripts/source-lists.mjs";

writeSourceLists();

// Node 26 strips types only; esbuild also compiles the parameter properties the sources use.
/** @type {import("esbuild").TransformOptions} */
const TRANSFORM = {
  loader: "ts",
  format: "esm",
  target: "esnext", // keeps import attributes (`with { type: "json" }`) as written
  sourcemap: "inline",
  tsconfigRaw: { compilerOptions: { useDefineForClassFields: true, verbatimModuleSyntax: true } },
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        error.code === "ERR_MODULE_NOT_FOUND" &&
        specifier.startsWith(".") &&
        specifier.endsWith(".js")
      ) {
        return nextResolve(`${specifier.slice(0, -".js".length)}.ts`, context);
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return nextLoad(url, context);
    const file = fileURLToPath(url);
    return {
      format: "module",
      source: transformSync(readFileSync(file, "utf8"), { ...TRANSFORM, sourcefile: file }).code,
      shortCircuit: true,
    };
  },
});
