import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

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

it("installed pack check replays fixture goldens in Node and workerd and rejects a changed reference", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "toolchain-conformance-"));
  const root = resolve(import.meta.dirname, "../../..");
  const options = {
    cwd: scratch,
    env: { ...process.env, NODE_PATH: "", TMPDIR: scratch },
    encoding: "utf8",
    timeout: 30_000,
  } as const;
  try {
    const tarball = execFileSync(
      process.execPath,
      [join(root, "packages/world-toolchain/release/pack.mjs"), scratch],
      options,
    ).trim();
    await writeFile(join(scratch, "package.json"), '{"private":true}');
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
        tarball,
      ],
      options,
    );
    await copyWrangler(scratch);
    const pack = join(scratch, "sample");
    await cp(join(root, "worlds/fixture"), pack, { recursive: true });
    const check = () =>
      spawnSync(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${scratch}`,
          `--allow-fs-write=${scratch}`,
          "--allow-child-process",
          join(scratch, "node_modules/.bin/clockgrove"),
          "pack",
          "check",
          "--pack",
          "sample",
        ],
        options,
      );
    const result = check();
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const { reports } = JSON.parse(result.stdout).result;
    expect(reports).toHaveLength(4);
    for (const [index, scenario] of ["neutral-conformance", "rule-chain"].entries()) {
      const node = reports[index * 2];
      expect(node).toMatchObject({ pack: "sample", scenario, runtime: `node/${process.version}` });
      expect(reports[index * 2 + 1]).toMatchObject({
        pack: "sample",
        scenario,
        runtime: "Cloudflare-Workers (workerd)",
        bundleHash: node.bundleHash,
      });
    }
    const golden = join(pack, "goldens/neutral-conformance.json");
    const original = await readFile(golden);
    await writeFile(golden, "{}");
    const rejection = check();
    expect(rejection.status, rejection.stderr).toBe(1);
    expect(JSON.parse(rejection.stdout).refusal.code).toBe("golden-match");
    expect(await readFile(golden, "utf8")).toBe("{}");
    expect(await readFile(join(pack, "goldens/neutral-conformance.actual.json"))).toEqual(original);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
