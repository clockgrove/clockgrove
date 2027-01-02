// Teaches Node's module loader the repository's `./x.js` -> `./x.ts` import convention and compiles
// its TypeScript, including syntax Node's strip-only mode does not support. Importing this module
// registers the hooks; the clockgrove executable and the Wave 1 long-run qualifier run the sources
// this way. The lists of feature modules, which no checkout holds, are written first.
import "../../../scripts/feature-lists.mjs";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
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

// A test run's own directory, which its setup makes and removes: the commands it starts each load
// the same few hundred sources, and the first to compile one leaves it here for the rest.
const cache = process.env.CLOCKGROVE_TYPESCRIPT_CACHE;

/** @param {string} file */
function compile(file) {
  const source = readFileSync(file, "utf8");
  const run = () => transformSync(source, { ...TRANSFORM, sourcefile: file }).code;
  if (!cache) return run();
  const kept = path.join(cache, createHash("sha256").update(`${file}\0${source}`).digest("hex"));
  if (existsSync(kept)) return readFileSync(kept, "utf8");
  const code = run();
  // Renamed into place, so another process never reads half of it.
  writeFileSync(`${kept}.${process.pid}`, code);
  renameSync(`${kept}.${process.pid}`, kept);
  return code;
}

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
    return { format: "module", source: compile(fileURLToPath(url)), shortCircuit: true };
  },
});
