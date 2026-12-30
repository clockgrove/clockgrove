// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 2
// test-claim: Pack build records scheduled work and private evidence, and both pack checks reject changed history.
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalBytes } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { checkSeedGenesis, checkValidateAndBuild } from "../conformance/checks.js";
import { checkExternalPack } from "../conformance/external.js";
import { loadPack } from "../conformance/pack-source.js";
import { packBuild, packTest, REPO_ROOT, tamperArtifact, temporaryDirectory } from "./helpers.js";

it("records the clock strike before arrival and refuses altered or missing history", async () => {
  const scratch = await temporaryDirectory();
  try {
    const pack = scratch.path;
    const original = join(REPO_ROOT, "worlds/mirror-room");
    await cp(join(original, "resources"), join(pack, "resources"), { recursive: true });
    const manifest = JSON.parse(await readFile(join(original, "manifest.json"), "utf8"));
    manifest.openingRun = { durationMs: { $bigint: "6000" } };
    await writeFile(join(pack, "manifest.json"), JSON.stringify(manifest));
    const artifact = join(pack, "artifact.json");
    const built = await packBuild(pack, artifact);
    expect(built.run.exitCode, JSON.stringify(built.envelope)).toBe(0);
    const path = join(pack, "opening-run.json");
    const bytes = await readFile(path);
    const decoded = decodeCanonicalBytes(bytes);
    if (!decoded.ok) throw new Error("expected a canonical opening record");
    const record = decoded.value as { run: { events: { type: string; eventId: string }[] } };
    const strike = record.run.events.find((event) => event.type === "resource.transferred");
    expect(strike?.eventId).toEqual(expect.any(String));
    expect(record).toMatchObject({
      run: {
        finalState: { simulationTime: 6000n },
        replay: { matches: true },
        events: expect.arrayContaining([
          expect.objectContaining({ type: "resource.transferred", simulationTime: 5000n }),
        ]),
      },
      cognitiveEvents: expect.arrayContaining([
        expect.objectContaining({
          draft: expect.objectContaining({
            type: "PerceptionRecorded",
            actorId: "mirror-room.mirror",
            payload: expect.objectContaining({
              sourceEventType: "resource.transferred",
              sourceEventId: strike?.eventId,
            }),
          }),
        }),
      ]),
    });
    const loaded = await loadPack(pack);
    await checkSeedGenesis(loaded, await checkValidateAndBuild(loaded));
    expect((await packTest(artifact)).run.exitCode).toBe(0);
    const altered = tamperArtifact(await readFile(artifact), (doc) =>
      Object.assign(doc, { openingRunHash: "0".repeat(64) }),
    );
    await writeFile(artifact, altered);
    expect((await packTest(artifact)).checks).toContainEqual({
      name: "seed-genesis",
      scenario: null,
      status: "failed",
    });
    await writeFile(path, canonicalBytes({ ...record, cognitiveEvents: [] }));
    await expect(checkExternalPack(pack)).rejects.toThrow("opening-run.json");
    await rm(path);
    await expect(checkExternalPack(pack)).rejects.toThrow("opening-run.json");
  } finally {
    await scratch.dispose();
  }
});
