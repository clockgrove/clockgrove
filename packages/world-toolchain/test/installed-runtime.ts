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
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    runtimeInstall: { scratch: string; local: boolean };
  }
}

// Copy the public peer's installed dependency graph so offline CI needs neither a
// registry nor a link back into the engine checkout.
async function copyWrangler(scratch: string) {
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
  const paths = project.vitest.state.getPaths();
  const local = paths.includes(join(import.meta.dirname, "local-world.journey.test.ts"));
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-install-"));
  project.provide("runtimeInstall", { scratch, local });
  return () => rm(scratch, { recursive: true, force: true });
}

// The first measured consumer builds the artifact. Publish its path atomically
// so other workers cannot use a partial archive or installation.
async function sharedPath(
  name: string,
  build: (scratch: string, local: boolean) => Promise<string>,
) {
  const { inject } = await import("vitest");
  const { scratch, local } = inject("runtimeInstall");
  const directory = join(scratch, name);
  const ready = join(directory, "ready");
  const failed = join(directory, "failed");
  if (!(await mkdir(directory, { recursive: true }))) {
    const deadline = performance.now() + optionsFor(scratch).timeout;
    while (!existsSync(ready)) {
      if (existsSync(failed)) throw new Error(`Shared ${name} failed in another worker`);
      if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${name}`);
      await delay(25);
    }
    return readFile(ready, "utf8");
  }
  try {
    const result = await build(directory, local);
    const pending = join(directory, "pending");
    await writeFile(pending, result);
    await rename(pending, ready);
    return result;
  } catch (error) {
    await writeFile(failed, "");
    throw error;
  }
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

export function packedToolchain() {
  return sharedPath("toolchain", (scratch) => pack("world-toolchain", scratch));
}

function sharedModules() {
  return sharedPath("modules", async (scratch, local) => {
    const options = optionsFor(scratch);
    await writeFile(join(scratch, "package.json"), '{"private":true}');
    const packages = [packedToolchain()];
    if (local) packages.push(pack("client", scratch));
    const packed = await Promise.allSettled(packages);
    const tarballs = packed.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    await promisify(execFile)(
      "npm",
      [
        "install",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--cache",
        join(scratch, "cache"),
        ...tarballs,
      ],
      options,
    );
    return join(scratch, "node_modules");
  });
}

export async function installRuntime(scratch: string, withClient = false) {
  await writeFile(join(scratch, "package.json"), '{"private":true}');
  // Wrangler is a separate peer. Copy it while the release packages build.
  const [installed, peer] = await Promise.allSettled([sharedModules(), copyWrangler(scratch)]);
  if (installed.status === "rejected") throw installed.reason;
  if (peer.status === "rejected") throw peer.reason;
  const source = installed.value;
  const client = join(source, "@clockgrove/client");
  cpSync(source, join(scratch, "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (path) => withClient || path !== client,
  });
  return optionsFor(scratch);
}
