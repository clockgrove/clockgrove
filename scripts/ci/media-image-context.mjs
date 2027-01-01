import "../feature-lists.mjs";
import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { bundleMedia } from "./media-factory-bundle.mjs";
import { stageDependencies } from "./media-factory-notices.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const directory = path.join(root, "apps/media-factory");

// Build from the same runtime as the npm package, without its release metadata or checkout.
export async function stageMediaImage(context) {
  const stage = path.join(context, "runtime");
  await mkdir(stage);
  const metafile = await bundleMedia(directory, stage);
  const notices = stageDependencies(directory, stage, {}, metafile, true);
  await writeFile(path.join(stage, "THIRD_PARTY_NOTICES.txt"), notices);
  await writeFile(path.join(stage, "package.json"), JSON.stringify({ type: "module" }));
  await copyFile(path.join(root, "LICENSES/MIT.txt"), path.join(stage, "LICENSE"));
  for (const file of ["NOTICE.md", "licenses", "runner.mjs", "container.mjs"])
    await cp(path.join(directory, file), path.join(stage, file), { recursive: true });
  const command = path.join(stage, "clockgrove-media");
  await copyFile(path.join(directory, "release/clockgrove-media.mjs"), command);
  await chmod(command, 0o755);
  await copyFile(path.join(directory, "Dockerfile"), path.join(context, "Dockerfile"));
}

// Stable across runners, mtimes and revisions. Include names, executable bits and file boundaries.
export async function imageDigest(context) {
  const hash = createHash("sha256");
  for (const name of (await readdir(context, { recursive: true })).sort()) {
    const file = path.join(context, name);
    const info = await stat(file);
    if (info.isDirectory()) continue;
    hash.update(JSON.stringify([name, info.mode & 0o111, info.size])).update(await readFile(file));
  }
  return hash.digest("hex");
}

// Match Wrangler's local build without adding an attestation manifest to the registry tag.
export function mediaImageBuildArgs(image, context) {
  return ["build", "--platform=linux/amd64", "--provenance=false", "--load", "-t", image, context];
}
