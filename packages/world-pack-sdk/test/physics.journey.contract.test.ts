import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  encodeResource,
  NAMED_RANDOM_ALGORITHM,
  validateWorldPack,
  type WorldPackPorts,
} from "../src/index.js";

const ports: WorldPackPorts = {
  canonicalBytes: encodeResource,
  commandCatalog: [],
  async sha256(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
  },
};
const authored = {
  movable: true,
  mass: 450,
  material: "granite",
  shape: "sphere",
  breakable: false,
};

async function source(state?: unknown, type = "clockgrove.physics") {
  const archetype = encodeResource({
    id: "unit.rock",
    version: 1,
    traits: [],
    components: state === undefined ? {} : { [type]: { type, version: 1, state } },
  });
  const clock = encodeResource({
    type: "clockgrove.clock-policy",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 60000n,
  });
  return {
    manifest: {
      schemaVersion: 2,
      id: "unit.physics",
      version: "1.0.0",
      engineCompatibility: ">=1.0.0 <2.0.0",
      dependencies: [],
      components: state === undefined ? [] : [{ type, version: 1 }],
      archetypes: [
        {
          id: "unit.rock",
          version: 1,
          path: "rock.json",
          sha256: await ports.sha256(archetype),
        },
      ],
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
      assets: [],
      seedCommands: [],
      migrations: [],
      expectedSeedProjectionHash: "0".repeat(64),
    },
    resources: { "rock.json": archetype, "clock.json": clock },
    dependencyArtifacts: [],
  };
}

it("preserves optional physics and refuses malformed fields and unknown types", async () => {
  for (const state of [authored, undefined]) {
    const result = await validateWorldPack(await source(state), ports);
    expect(result.ok && result.value.definitions.archetypes[0]?.components).toEqual(
      state === undefined
        ? {}
        : { "clockgrove.physics": { type: "clockgrove.physics", version: 1, state } },
    );
  }
  await expect(source({ ...authored, mass: 0.5 })).rejects.toThrow(
    "resource numbers must be safe integers",
  );
  for (const [field, value] of [
    ["movable", 1],
    ["mass", 0],
    ["material", " "],
    ["shape", "cloud"],
    ["breakable", "yes"],
  ] as const) {
    expect(await validateWorldPack(await source({ ...authored, [field]: value }), ports)).toEqual({
      ok: false,
      error: {
        code: "INVALID_STATE",
        path: `manifest.archetypes[0]#archetype.components["clockgrove.physics"].state.${field}`,
        message: expect.any(String),
      },
    });
  }
  expect(await validateWorldPack(await source(authored, "clockgrove.unknown"), ports)).toEqual({
    ok: false,
    error: {
      code: "UNKNOWN_COMPONENT_TYPE",
      path: "manifest.components[0].type",
      message: "unknown component type",
    },
  });
});

it("validates physics even on unreferenced traits", async () => {
  async function withTrait(mass: number) {
    const pack = await source({ ...authored, mass });
    const { archetypes, ...manifest } = pack.manifest;
    return validateWorldPack(
      { ...pack, manifest: { ...manifest, archetypes: [], traits: archetypes } },
      ports,
    );
  }

  const valid = await withTrait(authored.mass);
  expect(valid.ok && valid.value.definitions.traits[0]?.components).toEqual({
    "clockgrove.physics": { type: "clockgrove.physics", version: 1, state: authored },
  });
  expect(await withTrait(0)).toEqual({
    ok: false,
    error: {
      code: "INVALID_STATE",
      path: 'manifest.traits[0]#components["clockgrove.physics"].state.mass',
      message: expect.any(String),
    },
  });
});
