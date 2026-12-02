import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { canonicalBytes, sha256Hex } from "@clockgrove/kernel";
import { expect } from "vitest";
import { walk } from "../../cli/pack-source.js";
import { referenceMismatch } from "../../cli/reference.js";
import { WORLDS_ROOT } from "../../cli/repo.js";
import { discoverPackDirectories } from "../conformance/pack-source.js";
import { invoke } from "./helpers.js";

type Rec = Record<string, any>;

export async function committedScenarios(): Promise<{ pack: string; name: string }[]> {
  const found: { pack: string; name: string }[] = [];
  for (const directory of discoverPackDirectories())
    for (const file of (await readdir(join(directory, "scenarios"))).sort())
      found.push({ pack: relative(WORLDS_ROOT, directory), name: file.slice(0, -".json".length) });
  return found;
}

/**
 * The SHA-256 of every file under `root`. With `committedOnly`, a pack's git-ignored review copies
 * (`<pack>/outputs/` and `goldens/*.actual.json`, which a conformance run in a parallel test file may
 * write or remove at any moment) are left out, so only what a checkout commits is compared.
 */
export async function treeDigest(
  root: string,
  committedOnly = false,
): Promise<Record<string, string>> {
  const files: Record<string, Uint8Array> = {};
  if (committedOnly) await committedWalk(root, "", files);
  else await walk(root, "", files);
  return Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, sha256Hex(bytes)]));
}

async function committedWalk(
  base: string,
  relative: string,
  out: Record<string, Uint8Array>,
): Promise<void> {
  for (const entry of await readdir(join(base, relative), { withFileTypes: true })) {
    const next = relative === "" ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== "outputs") await committedWalk(base, next, out);
    } else if (entry.isFile() && !entry.name.endsWith(".actual.json"))
      out[next] = new Uint8Array(await readFile(join(base, next)));
  }
}

/**
 * Runs each named committed scenario through `simulate scenario --runtime node` and expects its
 * reference golden, passing assertions and Node observations, without changing anything under worlds/.
 */
export async function expectCommittedScenariosMatch(
  scenarios: readonly { pack: string; name: string }[],
): Promise<void> {
  const before = await treeDigest(WORLDS_ROOT, true);
  for (const { pack, name } of scenarios) {
    const { run, envelope } = await invoke(["simulate", "scenario", name, "--runtime", "node"]);
    expect(run.exitCode, name).toBe(0);
    const result = envelope.result as Rec;
    expect(result.golden).toEqual({ status: "match", difference: null });
    const reference = new Uint8Array(
      await readFile(join(WORLDS_ROOT, pack, "goldens", `${name}.json`)),
    );
    expect(
      await referenceMismatch(
        join(WORLDS_ROOT, pack),
        name,
        reference,
        canonicalBytes(result.bundle),
      ),
    ).toBeNull();
    expect((result.assertions as Rec[]).every((assertion) => assertion.passed === true)).toBe(true);
    expect(envelope.observations.runtime).toMatch(/^node\/v\d+\.\d+\.\d+/u);
  }
  expect(await treeDigest(WORLDS_ROOT, true)).toEqual(before);
}
