import { execFile } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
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

// One offline installation per Vitest run. Consumers get private copies so
// their permission scopes and cleanup never reach the shared installation.
export async function setup(project: TestProject) {
  const paths = project.vitest.state.getPaths();
  const local = paths.includes(join(import.meta.dirname, "local-world.journey.test.ts"));
  if (!local && !paths.includes(join(import.meta.dirname, "conformance.journey.test.ts"))) return;
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-install-"));
  project.provide("runtimeInstall", { scratch, local });
  return () => rm(scratch, { recursive: true, force: true });
}

// Claim the install inside the first measured journey. The other worker must
// see a completed npm install before it can copy anything.
async function sharedModules() {
  const { inject } = await import("vitest");
  const { scratch, local } = inject("runtimeInstall");
  const ready = join(scratch, "ready");
  const failed = join(scratch, "failed");
  const source = join(scratch, "node_modules");
  if (!(await mkdir(join(scratch, "claimed"), { recursive: true }))) {
    const deadline = performance.now() + optionsFor(scratch).timeout;
    while (!existsSync(ready)) {
      if (existsSync(failed)) throw new Error("Shared runtime install failed in another worker");
      if (performance.now() >= deadline) throw new Error("Timed out waiting for runtime install");
      await delay(25);
    }
    return source;
  }
  try {
    const root = resolve(import.meta.dirname, "../../..");
    const options = optionsFor(scratch);
    await writeFile(join(scratch, "package.json"), '{"private":true}');
    const packages = local ? ["world-toolchain", "client"] : ["world-toolchain"];
    // Both packers must finish before the caller can remove scratch on failure.
    const packed = await Promise.allSettled(
      packages.map((name) =>
        promisify(execFile)(
          process.execPath,
          [join(root, "packages", name, "release/pack.mjs"), scratch],
          options,
        ),
      ),
    );
    const tarballs = packed.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value.stdout.trim();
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
    await writeFile(ready, "");
    return source;
  } catch (error) {
    await writeFile(failed, "");
    throw error;
  }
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
