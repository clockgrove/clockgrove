import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  buildWorldPack,
  encodeResource,
  evaluateEcologyEnvelopes,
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
async function source(value: unknown) {
  const clock = encodeResource({
    type: "clockgrove.clock-policy",
    epoch: 0n,
    wallEpoch: "2026-01-01T00:00:00.000Z",
    simulationMillisecondsPerWallMillisecond: 1,
    decisionIntervalMs: 60000n,
  });
  const policy = encodeResource(value);
  return {
    manifest: {
      schemaVersion: 2,
      id: "fixture.ecology",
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
          id: "fixture.ecology",
          version: 1,
          path: "envelopes.json",
          sha256: await ports.sha256(policy),
        },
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
    resources: { "envelopes.json": policy, "clock.json": clock },
    dependencyArtifacts: [],
  };
}

it("builds pack envelopes for all eight measures and refuses malformed declarations at exact paths", async () => {
  const measures = {
    population: { min: 0, max: 100 },
    foodAvailability: { min: 0, max: 5000 },
    averageUnmetNeeds: { min: 0, max: 10000 },
    shelterUse: { min: 0, max: 10000 },
    eventVolume: { min: 0, max: 2000 },
    modelCalls: { min: 0, max: 0 },
    dormantActivations: { min: 0, max: 1000 },
    storageGrowth: { min: 0, max: 1000000 },
  };
  const policy = {
    type: "clockgrove.ecology-envelope-policy",
    schemaVersion: 1,
    windowMs: 60000,
    measures,
  };
  const built = await buildWorldPack(await source(policy), ports);
  expect(built.ok).toBe(true);
  if (!built.ok) throw new Error(built.error.message);
  const changed = await buildWorldPack(
    await source({ ...policy, measures: { ...measures, population: { min: 0, max: 101 } } }),
    ports,
  );
  expect(changed.ok).toBe(true);
  if (!changed.ok) throw new Error(changed.error.message);
  expect(changed.value.artifact.contentHash).not.toBe(built.value.artifact.contentHash);
  const without = await source(policy);
  without.manifest.policies.shift();
  delete (without.resources as Record<string, Uint8Array>)["envelopes.json"];
  expect((await buildWorldPack(without, ports)).ok).toBe(true);

  const invalid: [unknown, string, string][] = [
    [{ ...policy, schemaVersion: 2 }, "INVALID_POLICY", ".schemaVersion"],
    [{ ...policy, windowMs: 0 }, "INVALID_POLICY", ".windowMs"],
    [{ ...policy, windowMs: -1 }, "INVALID_POLICY", ".windowMs"],
    [{ ...policy, windowMs: "60000" }, "INVALID_POLICY", ".windowMs"],
    [{ ...policy, extra: true }, "UNKNOWN_FIELD", ".extra"],
    [{ ...policy, measures: null }, "INVALID_POLICY", ".measures"],
    [
      { ...policy, measures: { ...measures, extra: { min: 0, max: 1 } } },
      "UNKNOWN_FIELD",
      ".measures.extra",
    ],
  ];
  for (const field of ["schemaVersion", "windowMs", "measures"] as const) {
    const missing: Record<string, unknown> = { ...policy };
    delete missing[field];
    invalid.push([missing, "MISSING_FIELD", `.${field}`]);
  }
  for (const name of Object.keys(measures)) {
    const missing: Record<string, unknown> = { ...measures };
    delete missing[name];
    invalid.push([{ ...policy, measures: missing }, "MISSING_FIELD", `.measures.${name}`]);
    for (const [bounds, code, suffix] of [
      [null, "INVALID_POLICY", ""],
      [{ min: -1, max: 1 }, "INVALID_POLICY", ".min"],
      [{ min: 2, max: 1 }, "INVALID_POLICY", ".max"],
      [{ min: 0, max: "1" }, "INVALID_POLICY", ".max"],
      [{ max: 1 }, "MISSING_FIELD", ".min"],
      [{ min: 0 }, "MISSING_FIELD", ".max"],
      [{ min: 0, max: 1, extra: true }, "UNKNOWN_FIELD", ".extra"],
    ] as const) {
      invalid.push([
        { ...policy, measures: { ...measures, [name]: bounds } },
        code,
        `.measures.${name}${suffix}`,
      ]);
    }
  }
  for (const name of ["averageUnmetNeeds", "shelterUse"]) {
    invalid.push([
      { ...policy, measures: { ...measures, [name]: { min: 0, max: 10001 } } },
      "INVALID_POLICY",
      `.measures.${name}.max`,
    ]);
  }
  for (const [value, code, path] of invalid) {
    expect(await validateWorldPack(await source(value), ports)).toEqual({
      ok: false,
      error: { code, path: `manifest.policies[0]${path}`, message: expect.any(String) },
    });
  }
  const duplicate = await source(policy);
  duplicate.manifest.policies.push({
    ...duplicate.manifest.policies[0]!,
    id: "fixture.ecology-again",
    path: "again.json",
  });
  Object.assign(duplicate.resources, { "again.json": duplicate.resources["envelopes.json"] });
  expect(await buildWorldPack(duplicate, ports)).toEqual({
    ok: false,
    error: { code: "DUPLICATE_POLICY", path: "manifest.policies[2]", message: expect.any(String) },
  });
});

it("builds declared rule controls and reports complete windows without correcting measurements", async () => {
  const measures = {
    population: { min: 0, max: 10 },
    foodAvailability: { min: 10, max: 100 },
    averageUnmetNeeds: { min: 0, max: 5000 },
    shelterUse: { min: 0, max: 10000 },
    eventVolume: { min: 0, max: 20 },
    modelCalls: { min: 0, max: 5 },
    dormantActivations: { min: 0, max: 10 },
    storageGrowth: { min: 0, max: 1000 },
  };
  const policy = {
    type: "clockgrove.ecology-envelope-policy",
    schemaVersion: 1,
    windowMs: 1000,
    measures,
    controls: {
      population: "fixture.births",
      foodAvailability: "fixture.consumption",
      averageUnmetNeeds: "fixture.consumption",
      eventVolume: "fixture.storm",
    },
  };
  expect((await buildWorldPack(await source(policy), ports)).ok).toBe(true);
  const values = Object.freeze({
    population: 11,
    foodAvailability: 9,
    averageUnmetNeeds: 5001,
    shelterUse: 0,
    eventVolume: 21,
    modelCalls: 0,
    dormantActivations: 0,
    storageGrowth: 0,
  });
  expect(evaluateEcologyEnvelopes(policy, values)).toEqual({
    status: "outside",
    violations: [
      {
        measure: "population",
        value: 11,
        min: 0,
        max: 10,
        control: "proposed",
        ruleId: "fixture.births",
      },
      {
        measure: "foodAvailability",
        value: 9,
        min: 10,
        max: 100,
        control: "proposed",
        ruleId: "fixture.consumption",
      },
      {
        measure: "averageUnmetNeeds",
        value: 5001,
        min: 0,
        max: 5000,
        control: "proposed",
        ruleId: "fixture.consumption",
      },
      {
        measure: "eventVolume",
        value: 21,
        min: 0,
        max: 20,
        control: "proposed",
        ruleId: "fixture.storm",
      },
    ],
    commands: ["fixture.births", "fixture.consumption", "fixture.storm"].map((ruleId) => ({
      type: "DisableRule",
      payload: { schemaVersion: 1, ruleId },
    })),
  });
  const disabled = evaluateEcologyEnvelopes(policy, values, [
    "fixture.births",
    "fixture.consumption",
    "fixture.storm",
  ]);
  expect(disabled.status).toBe("outside");
  expect(disabled.commands).toEqual([]);
  expect(disabled.violations.map((v) => v.control)).toEqual([
    "disabled",
    "disabled",
    "disabled",
    "disabled",
  ]);
  expect(values.foodAvailability).toBe(9);
  expect(
    evaluateEcologyEnvelopes({ ...policy, controls: {} }, values).violations.map((v) => v.control),
  ).toEqual(["undeclared", "undeclared", "undeclared", "undeclared"]);
  expect(
    evaluateEcologyEnvelopes(policy, {
      population: 10,
      foodAvailability: 10,
      averageUnmetNeeds: 5000,
      shelterUse: 10000,
      eventVolume: 20,
      modelCalls: 5,
      dormantActivations: 10,
      storageGrowth: 1000,
    }),
  ).toEqual({ status: "inside", violations: [], commands: [] });
  for (const [controls, suffix] of [
    [{ population: "bad" }, "population"],
    [{ unknown: "fixture.storm" }, "unknown"],
  ] as const) {
    const result = await validateWorldPack(await source({ ...policy, controls }), ports);
    expect(result).toMatchObject({
      ok: false,
      error: { path: `manifest.policies[0].controls.${suffix}` },
    });
  }
});
