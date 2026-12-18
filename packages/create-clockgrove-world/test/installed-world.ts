import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    worldBootstrap: { bin: string; directory: string };
  }
}

export async function setup(project: TestProject) {
  const paths = project.vitest.state.getPaths();
  const selected = ["scaffold", "key-budget"].some((name) =>
    paths.includes(path.join(import.meta.dirname, `${name}.journey.test.ts`)),
  );
  if (!selected) return;
  // test/run.mjs already installed the packed creator in a private npm exec cache.
  const cache = process.env.SCAFFOLD_TEST_NPM_CACHE!;
  const [installed] = await readdir(path.join(cache, "_npx"));
  if (!installed) throw new Error("Missing packed creator installation");
  const bin = path.join(cache, "_npx", installed, "node_modules/.bin/create-clockgrove-world");
  const cli = await realpath(bin);
  const creator = path.resolve(path.dirname(cli), "..");
  const asset = path.dirname(createRequire(cli).resolve("@clockgrove/assetgrove/package.json"));
  const directory = await mkdtemp(path.join(tmpdir(), "world-bootstrap-"));
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const options = {
      cwd: directory,
      env: { ...process.env, npm_config_cache: cache },
      encoding: "utf8",
      timeout: 30_000,
    } as const;
    const archives = path.join(directory, ".clockgrove");
    await mkdir(archives);
    for (const file of ["toolchain.tgz", "playwright-core.tgz"])
      await copyFile(path.join(creator, file), path.join(archives, file));
    const pack = ["pack", asset, "--offline", "--ignore-scripts", "--silent", "--pack-destination"];
    const tarball = execFileSync("npm", [...pack, archives], options).trim();
    const assetFile = "assetgrove-0.3.10.tgz";
    await rename(path.join(archives, tarball), path.join(archives, assetFile));
    const dependencies = {
      "@clockgrove/assetgrove": `file:.clockgrove/${assetFile}`,
      "@clockgrove/world-toolchain": "file:.clockgrove/toolchain.tgz",
      "playwright-core": "file:.clockgrove/playwright-core.tgz",
    };
    await writeFile(
      path.join(directory, "package.json"),
      JSON.stringify({ name: "clockgrove-world", private: true, dependencies }),
    );
    const install = [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock",
      "--lockfile-version=3",
    ];
    execFileSync("npm", install, options);
    // Reuse only the exact bootstrap commands. Each CLI rewrites its own registry lock.
    await writeFile(
      path.join(directory, "npm"),
      `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
assert.equal(process.cwd(), process.env.BOOTSTRAP_WORLD);
if (args[0] === "pack") {
  assert.deepEqual(args, [...${JSON.stringify(pack)}, path.resolve(".clockgrove")]);
  fs.copyFileSync(path.join(__dirname, ".clockgrove", "${assetFile}"), ".clockgrove/${tarball}");
  console.log("${tarball}");
} else {
  assert.deepEqual(args, ${JSON.stringify(install)});
  assert.deepEqual(JSON.parse(fs.readFileSync("package.json")).dependencies, ${JSON.stringify(dependencies)});
  for (const name of ["toolchain.tgz", "playwright-core.tgz"]) {
    const file = path.join(".clockgrove", name);
    assert.ok(fs.readFileSync(file).equals(fs.readFileSync(path.join(__dirname, file))), file);
  }
  fs.copyFileSync(path.join(__dirname, "package-lock.json"), "package-lock.json");
  const modules = path.join(__dirname, "node_modules");
  if (process.env.WRITABLE_MODULES === "true") {
    require("node:child_process").execFileSync("cp", ["-a", modules, "node_modules"], {timeout: 30000});
  } else {
    // Git's node_modules/ ignore rule requires a real directory.
    fs.mkdirSync("node_modules");
    for (const name of fs.readdirSync(modules))
      fs.symlinkSync(path.join(modules, name), path.join("node_modules", name));
  }
}
`,
      { mode: 0o755 },
    );
    project.provide("worldBootstrap", { bin, directory });
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function bootstrap(world: string, writable = false) {
  const { inject } = await import("vitest");
  const { bin, directory } = inject("worldBootstrap");
  return {
    bin,
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      BOOTSTRAP_WORLD: world,
      WRITABLE_MODULES: String(writable),
    },
  };
}
