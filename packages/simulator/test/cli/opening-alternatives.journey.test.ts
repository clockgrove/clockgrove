// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Pack check reproduces one changed and one unchanged opening.
import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { checkSeedGenesis, checkValidateAndBuild } from "../conformance/checks.js";
import { checkExternalPack } from "../conformance/external.js";
import { loadPack } from "../conformance/pack-source.js";
import { packBuild, REPO_ROOT, temporaryDirectory } from "./helpers.js";

it("reruns one omitted strike and an unchanged alternative", async () => {
  const scratch = await temporaryDirectory();
  try {
    const pack = scratch.path;
    const original = join(REPO_ROOT, "worlds/mirror-room");
    await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
    const choice = { id: "hall.quiet", skipRule: "mirror-room.strike", occurrence: 1 };
    manifest.openingRun = {
      durationMs: { $bigint: "6000" },
      alternatives: [choice, { ...choice, id: "hall.later", occurrence: 2 }],
    };
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    const artifact = join(pack, "artifact.json");
    const built = await packBuild(pack, artifact);
    expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
    const path = join(pack, "opening-run.json");
    const bytes = await readFile(path);
    const decoded = decodeCanonicalBytes(bytes);
    if (!decoded.ok) throw new Error("expected a canonical opening record");

    const { alternatives, run } = decoded.value as any;
    expect(alternatives).toHaveLength(2);
    const [quiet, later] = alternatives;
    expect(quiet).toMatchObject({
      id: "hall.quiet",
      unchanged: false,
      firstDifference: { simulationTime: 5000n, actual: "resource.transferred" },
    });
    expect(quiet.run.events.map((e: { type: string }) => e.type)).not.toContain(
      "resource.transferred",
    );
    expect(later).toMatchObject({ unchanged: true, firstDifference: null, run });
    for (const { hash, run, resume, cognitiveEvents } of alternatives)
      expect(hash).toBe(
        createHash("sha256").update(canonicalBytes({ run, resume, cognitiveEvents })).digest("hex"),
      );
    const loaded = await loadPack(pack);
    await checkSeedGenesis(loaded, await checkValidateAndBuild(loaded));
    quiet.firstDifference.simulationTime = 5001n;
    // Even a newly checksummed file must agree with the independently replayed opening.
    const { checksum: _checksum, ...body } = decoded.value as Record<string, unknown>;
    const checksum = createHash("sha256").update(canonicalBytes(body)).digest("hex");
    await writeFile(path, canonicalBytes({ ...body, checksum }));
    await expect(checkExternalPack(pack)).rejects.toThrow("opening-run.json");
    manifest.openingRun.alternatives = [{ ...choice, secondChange: choice }];
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    expect((await packBuild(pack, artifact)).run.exitCode).not.toBe(0);
  } finally {
    await scratch.dispose();
  }
});
