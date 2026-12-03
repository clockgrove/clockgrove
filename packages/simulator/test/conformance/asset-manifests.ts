import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { decodeAnyAssetManifest } from "@clockgrove/contracts";
import { CHECKS, type ConformanceProblem, throwIfProblems } from "./failure.js";

/**
 * Every `*.json` under the world's asset-manifest directory decodes as the current asset-manifest
 * contract ([shared contracts](../../../../docs/protocols/shared-contracts.md#asset-manifests-and-pack-presentation)),
 * so a manifest that still records an atlas position fails naming `manifest.atlas`.
 */
export async function checkAssetManifests(pack: string, assetsRoot: string): Promise<void> {
  const problems: ConformanceProblem[] = [];
  const files = (await readdir(assetsRoot, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) {
    const where = relative(assetsRoot, file).split("\\").join("/");
    try {
      decodeAnyAssetManifest(JSON.parse(await readFile(file, "utf8")));
    } catch (error) {
      problems.push({
        pack,
        check: CHECKS.assetManifests,
        detail: `${where}: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  throwIfProblems(problems);
}
