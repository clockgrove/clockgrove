import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { external, stageDependencies } from "./media-factory-notices.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const directory = path.join(root, "apps/media-factory");
const output = path.resolve(process.argv[2]);
const scratch = await mkdtemp(path.join(tmpdir(), "media-pack-"));
const stage = path.join(scratch, "package");
try {
  const {
    private: _private,
    exports: _exports,
    scripts: _scripts,
    devDependencies: _dev,
    ...manifest
  } = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  manifest.bin = { "clockgrove-media": "./clockgrove-media.mjs" };
  manifest.exports = {
    "./package.json": "./package.json",
    "./clockgrove-media": "./clockgrove-media.mjs",
  };
  manifest.clockgroveRevision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const { metafile } = await build({
    absWorkingDir: directory,
    entryPoints: { command: "src/command.ts" },
    outdir: stage,
    entryNames: "[name]",
    outExtension: { ".js": ".mjs" },
    external,
    platform: "node",
    format: "esm",
    target: "node24",
    bundle: true,
    // A turn waits for a cold command. Keep upload and provider adapters off the draw path.
    splitting: true,
    minify: true,
    metafile: true,
    banner: {
      js: 'import { createRequire as mediaRequire } from "node:module"; const require = mediaRequire(import.meta.url);',
    },
  });
  for (const file of [
    "apps/media-factory/README.md",
    "apps/media-factory/release/clockgrove-media.mjs",
  ]) {
    await copyFile(path.join(root, file), path.join(stage, path.basename(file)));
  }
  await chmod(path.join(stage, "clockgrove-media.mjs"), 0o755);
  await copyFile(path.join(root, "LICENSES/MIT.txt"), path.join(stage, "LICENSE"));
  await writeFile(
    path.join(stage, "THIRD_PARTY_NOTICES.txt"),
    stageDependencies(directory, stage, manifest, metafile),
  );
  await writeFile(path.join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  await mkdir(output, { recursive: true });
  const archive = execFileSync(
    "npm",
    ["pack", stage, "--silent", "--ignore-scripts", "--pack-destination", output],
    { cwd: scratch, encoding: "utf8" },
  ).trim();
  const file = path.join(output, archive);
  const digest = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  await writeFile(file + ".sha256", digest + "  " + archive + "\n");
  console.log(file);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
