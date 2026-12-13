#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

const directory = path.resolve(import.meta.dirname, "..");
const root = path.resolve(directory, "../..");
const output = path.resolve(
  process.argv.slice(2).find((arg) => arg !== "--") ?? path.join(directory, ".release"),
);
const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "create-world-pack-"));
try {
  const stage = path.join(scratch, "package");
  await mkdir(path.join(stage, "bin"), { recursive: true });
  await mkdir(path.join(stage, "templates"));
  await mkdir(path.join(stage, "node_modules/@clockgrove/world-toolchain"), { recursive: true });
  const toolchain = execFileSync(
    process.execPath,
    [path.join(root, "packages/world-toolchain/release/pack.mjs"), scratch],
    { encoding: "utf8" },
  ).trim();
  await copyFile(toolchain, path.join(stage, "toolchain.tgz"));
  execFileSync("tar", [
    "-xzf",
    toolchain,
    "--strip-components=1",
    "-C",
    path.join(stage, "node_modules/@clockgrove/world-toolchain"),
  ]);
  await copyFile(path.join(directory, "src/cli.mjs"), path.join(stage, "bin/cli.mjs"));
  await chmod(path.join(stage, "bin/cli.mjs"), 0o755);
  await copyFile(path.join(directory, "src/check.mjs"), path.join(stage, "templates/check.mjs"));
  await copyFile(
    path.join(root, "templates/game-target/scripts/replay-world.mjs"),
    path.join(stage, "templates/replay-world.mjs"),
  );
  for (const name of ["LICENSE", "README.md"])
    await copyFile(path.join(name === "LICENSE" ? root : directory, name), path.join(stage, name));
  const packedDependencies = new Map();
  async function includeDependency(name, from) {
    const resolver = createRequire(path.join(from, "package.json"));
    let actual;
    for (const search of resolver.resolve.paths(name) ?? []) {
      try {
        actual = await realpath(path.join(search, name));
        break;
      } catch {}
    }
    if (!actual) throw new Error(`Cannot resolve dependency ${name}`);
    const manifest = JSON.parse(await readFile(path.join(actual, "package.json"), "utf8"));
    const previous = packedDependencies.get(name);
    if (previous) {
      if (previous !== manifest.version)
        throw new Error(`Conflicting bundled versions for ${name}`);
      return actual;
    }
    packedDependencies.set(name, manifest.version);
    await cp(actual, path.join(stage, "node_modules", name), {
      recursive: true,
      dereference: true,
      filter: (source) =>
        !source.includes(`${path.sep}node_modules${path.sep}`) ||
        (source.startsWith(actual) &&
          !source.slice(actual.length).includes(`${path.sep}node_modules`)),
    });
    for (const dependency of Object.keys(manifest.dependencies ?? {}))
      await includeDependency(dependency, actual);
    return actual;
  }
  await includeDependency("@clockgrove/assetgrove", directory);
  const playwright = await includeDependency("playwright-core", directory);
  const playwrightPack = JSON.parse(
    execFileSync(
      "npm",
      ["pack", playwright, "--json", "--ignore-scripts", "--pack-destination", scratch],
      { encoding: "utf8" },
    ),
  );
  await copyFile(
    path.join(scratch, playwrightPack[0].filename),
    path.join(stage, "playwright-core.tgz"),
  );
  const source = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  delete source.private;
  delete source.devDependencies;
  delete source.scripts;
  source.dependencies["@clockgrove/world-toolchain"] = "0.1.0";
  source.bundledDependencies = Object.keys(source.dependencies);
  source.bin = { "create-clockgrove-world": "bin/cli.mjs" };
  source.files = ["bin", "templates", "toolchain.tgz", "playwright-core.tgz"];
  await writeFile(path.join(stage, "package.json"), `${JSON.stringify(source, null, 2)}\n`);
  await mkdir(output, { recursive: true });
  const result = JSON.parse(
    execFileSync(
      "npm",
      ["pack", stage, "--json", "--ignore-scripts", "--pack-destination", output],
      { encoding: "utf8", cwd: scratch },
    ),
  );
  console.log(path.join(output, result[0].filename));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
