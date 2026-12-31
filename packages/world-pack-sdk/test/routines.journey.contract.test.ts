import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  buildWorldPack,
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
async function source(repertoire: unknown, familySafety?: unknown, lifecycle?: unknown) {
  const routines = encodeResource({
    type: "clockgrove.world-behavior-policy",
    policy: {
      schemaVersion: 1,
      version: "routines-1",
      decisionIntervalMs: 60000n,
      hungerPerInterval: 100,
      wetnessPerInterval: 100,
      dryingPerInterval: 100,
      environment: {
        schemaVersion: 1,
        dayLengthMs: 86400000n,
        phases: [{ name: "day", lightBand: "bright", startMs: 0n }],
        weatherSegments: [{ durationMs: 86400000n, rainIntensity: 0, temperatureBand: "mild" }],
        wetThreshold: 3000,
        discomfortThreshold: 6000,
      },
      wellbeing: {
        schemaVersion: 1,
        thirstPerInterval: 50,
        healthLossPerInterval: 100,
        healthRecoveryPerInterval: 50,
        urgentHunger: 7000,
        urgentThirst: 7000,
        criticalHealth: 2000,
      },
      utility: {
        schemaVersion: 1,
        scorer: "clockgrove.routine-utility",
        scorerVersion: 1,
        expectationWeight: 3000,
        travelWeight: 2000,
        unitsPerSecond: 1000n,
        perceptionRange: 5000n,
        biteQuantity: 1,
        ...(repertoire === undefined ? {} : { repertoire }),
        ...(familySafety === undefined ? {} : { familySafety }),
      },
      ...(lifecycle === undefined ? {} : { lifecycle }),
    },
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
      id: "unit.routines-pack",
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
        {
          id: "unit.routines",
          version: 1,
          path: "routines.json",
          sha256: await ports.sha256(routines),
        },
        { id: "unit.clock", version: 1, path: "clock.json", sha256: await ports.sha256(clock) },
      ],
      cognitiveSeeds: [],
      randomStreams: ["routines.choice", "routines.timing"].map((name) => ({
        name,
        algorithm: NAMED_RANDOM_ALGORITHM,
        algorithmVersion: 1,
        seed: "unit",
        state: [-1, 5, -6, 0],
        draws: 0,
      })),
      assets: [],
      seedCommands: [],
      migrations: [],
      expectedSeedProjectionHash: "0".repeat(64),
    },
    resources: { "routines.json": routines, "clock.json": clock },
    dependencyArtifacts: [],
  };
}

const repertoire = {
  schemaVersion: 1,
  choiceStream: "routines.choice",
  timingStream: "routines.timing",
  timingJitterMs: 30000n,
  routines: [
    { kind: "groom", where: "here", words: "Grooming", weight: 1000, durationMs: 60000n },
    {
      kind: "investigate",
      where: "place",
      words: "Investigating",
      weight: 2000,
      durationMs: 90000n,
    },
    {
      kind: "leave-den",
      where: "outside",
      words: "Leaving the den",
      weight: 3000,
      durationMs: 120000n,
    },
    { kind: "play", where: "here", words: "Playing", weight: 4000, durationMs: 150000n },
    { kind: "rest", where: "here", words: "Taking a break", weight: 5000, durationMs: 180000n },
    {
      kind: "return-den",
      where: "shelter",
      words: "Returning to the den",
      weight: 6000,
      durationMs: 210000n,
    },
  ],
};

it("builds a canonical six-routine repertoire and refuses malformed declarations and undeclared streams", async () => {
  const authored = await source(repertoire);
  const validated = await validateWorldPack(authored, ports);
  expect(validated.ok).toBe(true);
  if (!validated.ok) throw new Error(validated.error.message);
  expect(validated.value.behaviorPolicy?.utility?.repertoire).toEqual(repertoire);
  const built = await buildWorldPack(authored, ports);
  expect(built.ok).toBe(true);
  if (!built.ok) throw new Error(built.error.message);
  expect(await buildWorldPack(authored, ports)).toEqual(built);
  const changed = await buildWorldPack(
    await source({ ...repertoire, timingJitterMs: 30001n }),
    ports,
  );
  expect(changed.ok).toBe(true);
  if (!changed.ok) throw new Error(changed.error.message);
  expect(changed.value.artifact.contentHash).not.toBe(built.value.artifact.contentHash);
  const invalid: [unknown, string][] = [
    [{ ...repertoire, schemaVersion: 2 }, "schemaVersion"],
    [{ ...repertoire, extra: 1 }, "extra"],
    [{ ...repertoire, choiceStream: "" }, "choiceStream"],
    [{ ...repertoire, timingStream: "x".repeat(129) }, "timingStream"],
    [{ ...repertoire, timingStream: "routines.choice" }, "timingStream"],
    [{ ...repertoire, choiceStream: "missing" }, "choiceStream"],
    [{ ...repertoire, timingStream: "missing" }, "timingStream"],
    [{ ...repertoire, timingJitterMs: -1n }, "timingJitterMs"],
    [{ ...repertoire, timingJitterMs: 1n << 63n }, "timingJitterMs"],
    [{ ...repertoire, routines: [] }, "routines"],
    [{ ...repertoire, routines: [...repertoire.routines].reverse() }, "routines[1].kind"],
  ];
  for (const [field, bad] of [
    ["kind", "confront"],
    ["words", "  "],
    ["where", "elsewhere"],
    ["weight", 0],
    ["weight", 10001],
    ["durationMs", 0n],
    ["durationMs", 1n << 63n],
  ] as const)
    invalid.push([
      {
        ...repertoire,
        routines: [{ ...repertoire.routines[0], [field]: bad }, ...repertoire.routines.slice(1)],
      },
      `routines[0].${field}`,
    ]);
  for (const [value, path] of invalid) {
    const result = await validateWorldPack(await source(value), ports);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path: `manifest.policies[0]#policy.utility.repertoire.${path}`,
      },
    });
  }
  const missing = { ...repertoire } as Record<string, unknown>;
  delete missing.routines;
  expect(await validateWorldPack(await source(missing), ports)).toMatchObject({
    ok: false,
    error: {
      code: "INVALID_POLICY",
      path: "manifest.policies[0]#policy.utility.repertoire.routines",
    },
  });
});

it("refuses combined routine and need timing overflow at the authored field", async () => {
  const maximum = (1n << 63n) - 1n;
  const timing = (timingJitterMs: bigint, durationMs: bigint) => ({
    ...repertoire,
    timingJitterMs,
    routines: repertoire.routines.map((routine) => ({ ...routine, durationMs })),
  });
  for (const [value, path] of [
    [timing(127n, maximum), "routines[0].durationMs"],
    [timing(maximum - 59999n, 1n), "timingJitterMs"],
  ] as const) {
    expect(await validateWorldPack(await source(value), ports)).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path: `manifest.policies[0]#policy.utility.repertoire.${path}`,
      },
    });
  }
  expect((await validateWorldPack(await source(timing(127n, maximum - 127n)), ports)).ok).toBe(
    true,
  );
});

it("builds family safety declarations and refuses invalid bounds, stages and missing prerequisites", async () => {
  const family = {
    kind: "escape",
    words: "Escaping",
    dependentStages: ["young"],
    maxParentDistance: 2000n,
    refugeObjectId: "unit.den",
    rainIntensityAtLeast: 5000,
  };
  const lifecycle = {
    schemaVersion: 2,
    kinds: [
      {
        archetypes: ["unit.keeper@1"],
        stages: [
          { name: "young", startsAtAgeMs: 0n },
          { name: "adult", startsAtAgeMs: 10000n },
        ],
        lifespanMs: 1000000n,
        deathHealth: 0,
        reproduction: {
          fertileStages: ["adult"],
          conceptionIntervalMs: 60000n,
          conceptionChance: 0,
          coParent: "none",
          gestationMs: 30000n,
          gestationMilestones: [],
          cooldownMs: 60000n,
          maxPopulation: 8,
        },
        successorRule: null,
      },
    ],
  };
  expect((await validateWorldPack(await source(undefined, [family], lifecycle), ports)).ok).toBe(
    true,
  );
  const authored = await source(repertoire, [family], lifecycle);
  const built = await buildWorldPack(authored, ports);
  expect(built.ok).toBe(true);
  const valid = await validateWorldPack(authored, ports);
  expect(valid.ok && valid.value.behaviorPolicy?.utility?.familySafety).toEqual([family]);
  const invalid = [
    [{ ...family, maxParentDistance: -1n }, "maxParentDistance"],
    [{ ...family, maxParentDistance: 1n << 63n }, "maxParentDistance"],
    [{ ...family, rainIntensityAtLeast: 0 }, "rainIntensityAtLeast"],
    [{ ...family, rainIntensityAtLeast: 10001 }, "rainIntensityAtLeast"],
    [{ ...family, refugeObjectId: "" }, "refugeObjectId"],
    [{ ...family, dependentStages: [] }, "dependentStages"],
    [{ ...family, dependentStages: ["young", "adult"] }, "dependentStages[1]"],
    [{ ...family, dependentStages: ["young", "young"] }, "dependentStages[1]"],
    [{ ...family, dependentStages: ["missing"] }, "dependentStages[0]"],
    [{ ...family, extra: 1 }, "extra"],
  ] as const;
  for (const [value, path] of invalid)
    expect(
      await validateWorldPack(await source(repertoire, [value], lifecycle), ports),
    ).toMatchObject({
      ok: false,
      error: {
        code: "INVALID_POLICY",
        path: `manifest.policies[0]#policy.utility.familySafety[0].${path}`,
      },
    });
  for (const [routines, life] of [[repertoire, undefined]])
    expect(await validateWorldPack(await source(routines, [family], life), ports)).toMatchObject({
      ok: false,
      error: { code: "INVALID_POLICY", path: "manifest.policies[0]#policy.utility.familySafety" },
    });
});
