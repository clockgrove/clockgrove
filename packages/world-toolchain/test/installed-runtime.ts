import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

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

export async function installRuntime(scratch: string, withClient = false) {
  const root = resolve(import.meta.dirname, "../../..");
  const options = {
    cwd: scratch,
    env: { ...process.env, NODE_PATH: "", TMPDIR: scratch },
    encoding: "utf8",
    timeout: 30_000,
  } as const;
  await writeFile(join(scratch, "package.json"), '{"private":true}');
  const packages = withClient ? ["world-toolchain", "client"] : ["world-toolchain"];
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
  execFileSync(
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
  await copyWrangler(scratch);
  return options;
}
