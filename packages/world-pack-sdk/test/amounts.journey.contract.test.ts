// test-tier: 0
// test-seconds: 0.2
// test-claim: A pack declares its own kinds that come in amounts, with their words, mass, whether
//   they split and what is made of them, and is refused at the field that is wrong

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
const log = {
  kind: "log",
  one: "log",
  many: "logs",
  description: "Split oak.",
  mass: 12_000,
  splits: true,
  archetypeId: "unit.heap@1",
};
const wool = { material: "wool", shape: "box", breakable: false };
const sheep = {
  ...log,
  uses: ["strike"],
  physics: wool,
  kind: "moor-sheep",
  one: "sheep",
  many: "sheep",
  names: ["Bramble"],
};
const amounts = {
  schemaVersion: 1,
  kinds: [log, sheep],
  recipes: [
    {
      id: "hurdle",
      name: "A hurdle",
      uses: [{ kind: "log", quantity: 2 }],
      makes: { kind: "food", quantity: 1 },
    },
  ],
};
const upkeep = {
  id: "night-fire",
  principalId: "steward",
  firstAtMs: 1000n,
  periodMs: 86_400_000n,
  command: {
    type: "amount.settle",
    payload: { schemaVersion: 1, objectId: "woodpile", kind: "log", change: "use", quantity: 6 },
  },
};

async function validated(declared: object, command: object = upkeep.command) {
  const resources = {
    "heap.json": encodeResource({ id: "unit.heap", version: 1, traits: [], components: {} }),
    "behavior.json": encodeResource({
      type: "clockgrove.world-behavior-policy",
      policy: {
        schemaVersion: 1,
        version: "amounts-1",
        decisionIntervalMs: 60_000n,
        hungerPerInterval: 100,
        wetnessPerInterval: 100,
        dryingPerInterval: 100,
        hungerWeight: 5000,
        shelterWeight: 5000,
        amounts: declared,
        processes: [{ ...upkeep, command }],
      },
    }),
    "clock.json": encodeResource({
      type: "clockgrove.clock-policy",
      epoch: 0n,
      wallEpoch: "2026-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 60_000n,
    }),
  };
  const entry = async (id: string, path: keyof typeof resources) => ({
    id,
    version: 1,
    path,
    sha256: await ports.sha256(resources[path]),
  });
  return validateWorldPack(
    {
      manifest: {
        schemaVersion: 2,
        id: "unit.amounts",
        version: "1.0.0",
        engineCompatibility: ">=1.0.0 <2.0.0",
        dependencies: [],
        components: [],
        archetypes: [await entry("unit.heap", "heap.json")],
        traits: [],
        actors: [],
        spaces: [],
        rules: [],
        capabilities: [],
        policies: [
          await entry("unit.behavior", "behavior.json"),
          await entry("unit.clock", "clock.json"),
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
      resources,
      dependencyArtifacts: [],
    },
    ports,
  );
}

it("reads a pack's own kinds, and refuses a declaration at the field that is wrong", async () => {
  const pack = await validated(amounts);
  if (!pack.ok) throw new Error(`${pack.error.path}: ${pack.error.message}`);
  expect(pack.value.behaviorPolicy?.amounts).toEqual(amounts);
  expect(pack.value.behaviorPolicy?.processes).toEqual([upkeep]);

  const { mass: _mass, ...weightless } = log;
  const settle = (change: object) => ({
    ...upkeep.command,
    payload: { ...upkeep.command.payload, ...change },
  });
  const refusals = [
    await validated({ ...amounts, kinds: [weightless] }),
    await validated({ ...amounts, kinds: [{ ...log, kind: "water" }] }),
    await validated({ ...amounts, kinds: [{ ...log, uses: ["strike"] }] }),
    await validated({ ...amounts, kinds: [{ ...log, archetypeId: "unit.missing@1" }] }),
    await validated({
      ...amounts,
      recipes: [{ ...amounts.recipes[0], uses: [{ kind: "nail", quantity: 1 }] }],
    }),
    await validated(amounts, settle({ kind: "nail" })),
    await validated(amounts, settle({ when: { phases: ["night"] } })),
  ].map((result) => (result.ok ? "accepted" : [result.error.code, result.error.path]));
  const at = (path: string) => ["INVALID_POLICY", `manifest.policies[0]#policy.${path}`];
  expect(refusals).toEqual([
    at("amounts.kinds.0.mass"),
    at("amounts.kinds.0.kind"),
    at("amounts.kinds.0.physics"),
    at("amounts.kinds.0.archetypeId"),
    at("amounts.recipes.0"),
    at("processes[0].command.payload.kind"),
    at("processes[0].command.payload.when.phases"),
  ]);
});
