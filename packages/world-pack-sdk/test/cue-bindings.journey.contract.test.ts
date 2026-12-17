import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  buildWorldPack,
  encodeResource,
  NAMED_RANDOM_ALGORITHM,
  type WorldPackPorts,
} from "../src/index.js";

it("builds sorted cue bindings and refuses unknown cues and assets at their source paths", async () => {
  const ports: WorldPackPorts = {
    canonicalBytes: encodeResource,
    commandCatalog: [],
    async sha256(bytes) {
      return createHash("sha256").update(bytes).digest("hex");
    },
  };
  const clock = encodeResource({
    type: "clockgrove.clock-policy",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 60000n,
  });
  const assets = [{ id: "water.slosh" }, { id: "water.spray" }];
  const manifest = {
    schemaVersion: 2,
    id: "unit.cues",
    version: "1.0.0",
    engineCompatibility: ">=1.0.0 <2.0.0",
    dependencies: [],
    components: [],
    archetypes: [],
    traits: [],
    actors: [],
    spaces: [],
    rules: [],
    capabilities: [],
    policies: [
      { id: "unit.clock", version: 1, path: "clock.json", sha256: await ports.sha256(clock) },
    ],
    cognitiveSeeds: [],
    randomStreams: [
      {
        name: "weather",
        algorithm: NAMED_RANDOM_ALGORITHM,
        algorithmVersion: 1,
        seed: "unit",
        state: [-1, 5, -6, 0],
        draws: 0,
      },
    ],
    assets,
    seedCommands: [],
    migrations: [],
    expectedSeedProjectionHash: "0".repeat(64),
  };
  const build = (cueBindings: unknown[]) =>
    buildWorldPack(
      {
        manifest: { ...manifest, cueBindings },
        resources: { "clock.json": clock },
        dependencyArtifacts: [],
      },
      ports,
    );
  const cueBindings = [
    { cue: "footstep", sound: "water.slosh" },
    { cue: "particle", effect: "water.spray" },
    { cue: "splash", sound: "water.slosh", effect: "water.spray" },
  ];
  const built = await build([...cueBindings].reverse());
  if (!built.ok) throw new Error(built.error.message);
  expect(JSON.parse(new TextDecoder().decode(built.value.bytes.assetManifest))).toEqual({
    kind: "clockgrove.world-pack.asset-manifest",
    version: 1,
    assets,
    cueBindings,
  });
  for (const [binding, code, path] of [
    [{ cue: "mist", effect: "water.spray" }, "UNKNOWN_CUE", ".cue"],
    [{ cue: "particle", effect: "water.mist" }, "UNKNOWN_ASSET", ".effect"],
    [{ cue: "splash", effect: "water.spray", sound: "water.mist" }, "UNKNOWN_ASSET", ".sound"],
    [{ cue: "footstep" }, "MISSING_FIELD", ""],
  ] as const) {
    expect(await build([binding])).toMatchObject({
      ok: false,
      error: { code, path: `manifest.cueBindings[0]${path}` },
    });
  }
});
