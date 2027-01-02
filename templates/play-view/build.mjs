import { copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";

const source = import.meta.dirname;
const outdir = process.argv[2];
if (!outdir) throw new Error("Supply the output directory for the play view.");
await build({
  entryPoints: [resolve(source, "main.ts")],
  bundle: true,
  format: "esm",
  minify: true,
  nodePaths: [resolve(source, "../../apps/runtime/node_modules")],
  outdir,
});
await copyFile(resolve(source, "index.html"), resolve(outdir, "index.html"));
