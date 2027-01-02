import { execFile } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    runtimeInstall: string;
  }
}

// Copy the public peer's installed dependency graph so offline CI needs neither a
// registry nor a link back into the engine checkout.
export async function copyWrangler(scratch: string) {
  const copies = new Map<string, string>();
  async function copy(name: string, from: string, into: string, optional = false) {
    const source = createRequire(from)
      .resolve.paths(name)
      ?.map((path) => join(path, name))
      .find((path) => existsSync(join(path, "package.json")));
    if (!source && optional) return;
    if (!source || name.startsWith("@clockgrove/"))
      throw new Error(`Unexpected runtime dependency ${name}`);
    const directory = await realpath(source);
    const target = join(into, "node_modules", name);
    await mkdir(dirname(target), { recursive: true });
    const previous = copies.get(directory);
    if (previous) return symlink(previous, target, "dir");
    copies.set(directory, target);
    cpSync(directory, target, {
      recursive: true,
      filter: (path) => path !== join(directory, "node_modules"),
    });
    const manifest = join(directory, "package.json");
    const { dependencies, optionalDependencies } = JSON.parse(await readFile(manifest, "utf8"));
    for (const child of Object.keys({ ...dependencies, ...optionalDependencies })) {
      await copy(child, manifest, target, Object.hasOwn(optionalDependencies ?? {}, child));
    }
  }
  await copy("wrangler", import.meta.url, scratch);
}

function optionsFor(scratch: string) {
  return {
    cwd: scratch,
    env: { ...process.env, NODE_PATH: "", TMPDIR: scratch },
    encoding: "utf8",
    timeout: 30_000,
  } as const;
}

// Only the scratch directory is shared before the per-file timer starts.
export async function setup(project: TestProject) {
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-install-"));
  project.provide("runtimeInstall", scratch);
  return () => rm(scratch, { recursive: true, force: true });
}

async function pack(name: string, scratch: string) {
  const script = resolve(import.meta.dirname, "../..", name, "release/pack.mjs");
  const result = await promisify(execFile)(
    process.execPath,
    [script, scratch],
    optionsFor(scratch),
  );
  return result.stdout.trim();
}

const standaloneManifest = '{"private":true,"type":"module"}\n';

async function install(name: string, directory: string) {
  await mkdir(directory);
  await writeFile(join(directory, "package.json"), standaloneManifest);
  const tarball = await pack(name, directory);
  await promisify(execFile)(
    "npm",
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      join(directory, "cache"),
      tarball,
    ],
    optionsFor(directory),
  );
}

export async function installToolchain(scratch: string) {
  const { inject } = await import("vitest");
  const directory = join(inject("runtimeInstall"), "toolchain");
  // Files run two at a time. Each may install, and the first whole install is the one they share.
  if (!existsSync(directory)) {
    const own = `${directory}-${process.pid}`;
    await install("world-toolchain", own);
    await rename(own, directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
    });
  }
  await writeFile(join(scratch, "package.json"), standaloneManifest);
  cpSync(join(directory, "node_modules"), join(scratch, "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
  });
}

async function installClient(scratch: string) {
  const directory = join(scratch, "client-install");
  await install("client", directory);
  cpSync(
    join(directory, "node_modules/@clockgrove/client"),
    join(scratch, "node_modules/@clockgrove/client"),
    { recursive: true },
  );
  await rm(directory, { recursive: true, force: true });
}

export async function installRuntime(scratch: string, withClient = false) {
  const pending = [installToolchain(scratch), copyWrangler(scratch)];
  if (withClient) pending.push(installClient(scratch));
  for (const result of await Promise.allSettled(pending)) {
    if (result.status === "rejected") throw result.reason;
  }
  return optionsFor(scratch);
}
