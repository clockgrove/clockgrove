import { createWorldState, decodeWorldScenario, deriveEnvironmentState } from "@clockgrove/domain";
import { utilitySample, WITH } from "./decisions.scenario.js";
import { scenarioInput, stateHash } from "./weather-needs.scenario.js";

export async function shop({ supply = 1, cost = 2, beliefAt = 0n, coins = 30, stock = 3 } = {}) {
  const sample = utilitySample(
    WITH({
      actors: [
        ["cooper", null],
        ["buyer", null],
      ],
      items: [],
      scripted: [
        {
          kind: "belief",
          ref: "scripted:oak",
          actorId: "cooper",
          targetObjectId: "oak",
          value: 1000,
          effectiveAt: beliefAt,
        },
      ],
    }),
  );
  const { policy } = sample.pack;
  policy.amounts = {
    schemaVersion: 1,
    kinds: ["shell", "barrel", "wood"].map((kind) => ({
      kind,
      one: kind,
      many: kind + "s",
      mass: 5,
      splits: true,
      archetypeId: "reference.bowl@1",
    })),
  };
  policy.shops = {
    schemaVersion: 1,
    money: "shell",
    listings: [
      {
        actorId: "cooper",
        stockId: "stock",
        unitPrice: 6,
        pricing: {
          inputId: "oak",
          lowAt: 1,
          replacementCost: cost,
          beliefRef: "scripted:oak",
          premium: 1,
          reason: "I doubt I can replace this oak.",
        },
      },
    ],
  };
  const actors = sample.initialState.entities;
  for (const actor of actors) actor.containment = { kind: "persona-inventory", capacity: 8 };
  for (const [objectId, kind, quantity, containerId] of [
    ["oak", "wood", supply, null],
    ["stock", "barrel", stock, null],
    ["basket", "barrel", 0, "buyer"],
    ["wallet", "shell", coins, "buyer"],
    ["till", "shell", 0, "cooper"],
  ] as const)
    actors.push({
      objectId,
      archetypeId: "reference.bowl@1",
      pose: actors[0].pose,
      spaceId: actors[0].spaceId,
      containment: { kind: "object", capacity: 1, ...(containerId && { containerId }) },
      resource: { kind, quantity },
    });
  const decoded = decodeWorldScenario(sample, await stateHash(sample));
  const { pack } = decoded;
  const initialState = createWorldState({
    ...decoded.initialState,
    environment: deriveEnvironmentState(pack.policy.environment!, 0n as never),
  });
  const template = await scenarioInput(undefined, 0, 32, {}, 32, { pack, initialState });
  return { template, state: template.partition.state, schedules: template.schedules };
}
