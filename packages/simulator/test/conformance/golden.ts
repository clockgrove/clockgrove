import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type BundleDifference, bytesEqual, describeDifference } from "../../cli/difference.js";
import { ACTUAL_SUFFIX } from "../../cli/pack-source.js";
import type { LoadedPack } from "./pack-source.js";

export { type BundleDifference, bytesEqual, describeDifference };

/** Where a scenario's actual reference is written for review: next to its reference, git-ignored. */
export const actualReferencePath = (pack: LoadedPack, scenario: string): string =>
  join(pack.directory, "goldens", `${scenario}${ACTUAL_SUFFIX}`);

/**
 * Writes the actual reference bytes to `goldens/<scenario>.actual.json` in the pack and returns that
 * path; `pnpm run goldens:regenerate` moves it over the reference. The reference itself is never
 * written.
 */
export async function writeActualReference(
  pack: LoadedPack,
  scenario: string,
  bytes: Uint8Array,
): Promise<string> {
  const path = actualReferencePath(pack, scenario);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return path;
}

/** Removes a stale actual reference once the reference matches. */
export async function removeActualReference(pack: LoadedPack, scenario: string): Promise<void> {
  await rm(actualReferencePath(pack, scenario), { force: true });
}
