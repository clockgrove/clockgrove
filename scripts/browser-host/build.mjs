import "../feature-lists.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const output = path.join(root, "dist/browser-host");
export async function buildBrowserHost(directory = output) {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["scripts/browser-host/entry.ts"],
    outfile: path.join(directory, "host.mjs"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    metafile: true,
    write: false,
  });
  assert.equal(result.outputFiles.length, 1, "one browser module");
  assert.equal(Object.keys(result.metafile.outputs).length, 1, "one bundle output");
  for (const generated of Object.values(result.metafile.outputs))
    assert.deepEqual(generated.imports, [], "self-contained browser module, no external imports");
  const file = result.outputFiles[0];
  const receipt = {
    format: "esm",
    platform: "browser",
    bytes: file.contents.length,
    sha256: createHash("sha256").update(file.contents).digest("hex"),
  };
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "host.mjs"), file.contents);
  await writeFile(path.join(directory, "size.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(`browser host: ${receipt.bytes} bytes, sha256 ${receipt.sha256}`);
  return receipt;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildBrowserHost();
