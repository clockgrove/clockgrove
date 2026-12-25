import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewSeedProjection } from "../../src/index.js";
import { loadPack, REPO_ROOT } from "../conformance/pack-source.js";

const BY_HAND = join(import.meta.dirname, "wickerfold-by-hand");
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/**
 * A copy of Wickerfold whose growers have no working day, so a test can send each of their commands
 * itself, with the day and month those commands make up as its scenarios, written to `pack`.
 */
export async function writeQuietWickerfold(pack: string): Promise<string> {
  await cp(join(REPO_ROOT, "worlds/wickerfold"), pack, { recursive: true });
  await cp(BY_HAND, join(pack, "scenarios"), { recursive: true });
  const path = "policies/behavior.json";
  const behavior = JSON.parse(await readFile(join(pack, "resources", path), "utf8"));
  delete behavior.policy.utility.work;
  const bytes = JSON.stringify(behavior);
  await writeFile(join(pack, "resources", path), bytes);
  const manifest = JSON.parse(await readFile(join(pack, "manifest.json"), "utf8"));
  manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 = sha256(bytes);
  const save = () => writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
  await save();
  const { source } = await loadPack(pack);
  const preview = await previewSeedProjection(source, { sha256: async (value) => sha256(value) });
  if (!preview.ok) throw new Error(JSON.stringify(preview.error));
  manifest.expectedSeedProjectionHash = preview.value.actual;
  await save();
  return pack;
}

/** The quiet Wickerfold, loaded. */
export async function quietWickerfold() {
  const pack = await mkdtemp(join(tmpdir(), "quiet-wickerfold-"));
  try {
    return await loadPack(await writeQuietWickerfold(pack));
  } finally {
    await rm(pack, { recursive: true, force: true });
  }
}
