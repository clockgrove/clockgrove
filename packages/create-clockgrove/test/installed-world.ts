import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// The missing-browser checker only reads the successful bootstrap. npm ci has its own tree.
export async function reuseBootstrap(world: string, failed: string) {
  const directory = path.join(path.dirname(world), "bootstrap");
  await mkdir(directory);
  await writeFile(
    path.join(directory, "npm"),
    `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = ${JSON.stringify(world)};
const args = process.argv.slice(2);
assert.equal(process.cwd(), fs.realpathSync(${JSON.stringify(failed)}));
const manifest = require(path.join(source, "package.json"));
if (args[0] === "pack") {
  assert.deepEqual(args.slice(2), ["--offline", "--ignore-scripts", "--silent", "--pack-destination", path.resolve(".clockgrove")]);
  assert.equal(require(path.join(args[1], "package.json")).name, "@clockgrove/assetgrove");
  const asset = manifest.dependencies["@clockgrove/assetgrove"].slice("file:".length);
  fs.copyFileSync(path.join(source, asset), ".clockgrove/packed.tgz");
  console.log("packed.tgz");
} else {
  assert.deepEqual(args, ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock", "--lockfile-version=3"]);
  manifest.dependencies.clockgrove = "file:.clockgrove/toolchain.tgz";
  assert.deepEqual(JSON.parse(fs.readFileSync("package.json")), manifest);
  for (const file of Object.values(manifest.dependencies)) {
    const archive = file.slice("file:".length);
    assert.ok(fs.readFileSync(archive).equals(fs.readFileSync(path.join(source, archive))), archive);
  }
  fs.copyFileSync(path.join(source, "package-lock.json"), "package-lock.json");
  fs.symlinkSync(path.join(source, "node_modules"), "node_modules", "dir");
}
`,
    { mode: 0o755 },
  );
  return { PATH: `${directory}:${process.env.PATH}` };
}
