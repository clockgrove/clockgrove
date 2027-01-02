import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import { readPackDirectory, sdkSource } from "../../packages/simulator/cli/pack-source.ts";
import {
  createSimulatorPackPorts,
  runScenario,
  seedGenesis,
} from "../../packages/simulator/src/index.ts";
import { referenceStateInvariant } from "../../packages/testkit/src/soak/native.mjs";
import { SCENARIO_SOAK_MEASURES } from "../../packages/testkit/src/soak/scenario.mjs";
import { buildWorldPack } from "../../packages/world-pack-sdk/src/index.ts";

const source = sdkSource(
  await readPackDirectory(new URL("../../worlds/fixture/reference/", import.meta.url).pathname),
);
const sha256 = async (bytes) => createHash("sha256").update(bytes).digest("hex");
const built = await buildWorldPack(source, createSimulatorPackPorts({ sha256 }));

test("the native world comparison allows a resident to move but notices a moved building, a changed plant and a shifted timer", async () => {
  expect(built.ok).toBe(true);
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, { sha256 });
  expect(seeded.ok).toBe(true);
  const state = seeded.value.bundle.state;
  const invariant = (value) => referenceStateInvariant(value, {}, {});
  const moved = structuredClone(state);
  const resident = moved.entities.find((entity) => entity.objectId === "fixture.companion");
  expect(resident.actor).toBeDefined();
  resident.pose.coordinates[0] += 1n;
  expect(invariant(moved)).toEqual(invariant(state));

  for (const mutate of [
    (copy) => {
      copy.entities.find((entity) => entity.objectId === "fixture.den").pose.coordinates[0] += 1n;
    },
    (copy) => {
      copy.ecology.plants.find((plant) => plant.objectId === "fixture.cedar").stage += 1;
    },
    (copy) => {
      copy.processes[0].nextAt += 1n;
    },
  ]) {
    const copy = structuredClone(state);
    mutate(copy);
    expect(invariant(copy)).not.toEqual(invariant(state));
  }
});

test("the scenario soak measures are the ones the report schema names", async () => {
  const schema = JSON.parse(
    await readFile(new URL("../../schemas/soak-report.schema.json", import.meta.url), "utf8"),
  );
  expect(SCENARIO_SOAK_MEASURES).toEqual(schema.$defs.sample.properties.measure.enum);
});

test("a scenario refuses an author with an empty membership", async () => {
  expect(built.ok).toBe(true);
  const artifact = built.value.artifact;
  const scenario = {
    kind: "clockgrove.scenario",
    schemaVersion: 1,
    name: "author-refusal",
    pack: { id: artifact.packId, version: artifact.version },
    learning: "off",
    rules: "off",
    steps: [
      {
        kind: "command",
        key: "resident",
        type: "world.entity.create",
        version: 1,
        payload: {
          schemaVersion: 1,
          opId: "resident",
          action: "create",
          target: "entity",
          id: "soak.resident-1",
          symbol: null,
          archetypeId: "fixture.resident-kind@1",
          spaceId: { id: "fixture.neighborhood" },
          locationId: { id: "fixture.den" },
        },
      },
    ],
  };
  const malformed = await runScenario(
    { artifact, source, scenario },
    {
      sha256,
      authoredBranch: { principalId: "soak-author", worldMembershipId: "" },
    },
  );
  expect(malformed).toMatchObject({
    ok: false,
    error: { code: "MALFORMED_INPUT", path: "ports.authoredBranch" },
  });
});
