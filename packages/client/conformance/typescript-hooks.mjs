// Lets Node run the client's TypeScript sources directly: resolves the repository's `./x.js` imports
// to `./x.ts` and compiles them; the conformance CLI and the plain-text client load it. A copy of
// packages/simulator/cli/typescript-hooks.mjs, which this package does not depend on.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";

// Node 26 strips types only; esbuild also compiles the parameter properties the sources use.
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
