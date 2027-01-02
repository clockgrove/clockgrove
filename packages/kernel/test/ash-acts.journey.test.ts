// test-tier: 0
// test-seconds: 1
// test-claim: Burned groups, cans, keys, loads and recall containers lose their original uses together.

import type {
  EventId,
  ObjectId,
  PrincipalId,
  SpaceId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { sentenceName } from "@clockgrove/contracts";
import type { WorldBehaviorPolicy, WorldEntity, WorldState } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { decideVisitorAction, decideVisitorMobility, emptyVisitorSenses } from "../src/index.js";
import { prepareClash } from "../src/visitor/clash.js";
import { decideDamage } from "../src/visitor/damage.js";
import { visitorUseLimit } from "../src/visitor/effects.js";
import { decideVisitorPlot, plotsFamily } from "../src/visitor/families/plots.js";
import { decideRecall } from "../src/visitor/families/recalling.js";
import { thingMass, thingName } from "../src/visitor/loads.js";
import type { InstalledMap } from "../src/visitor/possessions.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const spaceId = "zone" as SpaceId;
const id = (name: string) => name as ObjectId;
const body = (name: string) => ({
  personaId: name as WorldPersonaId,
  principalId: name as PrincipalId,
  worldMembershipId: name as WorldMembershipId,
  placedBy: name as EventId,
  spaceId,
  turn: 1,
  discoveries: [],
  crossings: [],
});
const visitor = {
  ...body("ann"),
  senses: emptyVisitorSenses,
  roles: [],
  presentPersonas: [body("ann").personaId],
};
const held = (name: string) => [
  { objectId: id(name), holder: { kind: "persona" as const, personaId: visitor.personaId } },
];
const names = ["red", "blue", "key", "can", "chair", "box", "coin"];
const policy: InstalledMap = {
  entrySpaceId: spaceId,
  spaceDefinitions: [{ id: spaceId, parent: null, version: 1 }],
  spaces: [
    { id: spaceId, name: "Hall", description: "Inside", exits: [{ name: "out", to: "yard" }] },
    { id: "yard", name: "Yard", description: "Outside", exits: [] },
  ],
  entities: names.map((name) => ({
    id: name,
    name,
    description: name,
    toolUses: ["strike"],
    targetUses: ["strike"],
    visitorUses: ["strike"],
  })),
  fastenings: [
    {
      id: "gate",
      kind: "lock",
      on: { spaceId, exit: "out" },
      keyId: "key",
      fastened: true,
      withstands: 90,
    },
  ],
  mobility: {
    acceptsGifts: [],
    archetypes: [{ id: "fixture.object", mobility: "world", container: { open: true } }],
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "fixture",
        rules: {
          pickup: "allow",
          moveWithinSpace: "allow",
          placeInContainer: "allow",
          drop: "allow",
        },
      },
    ],
  },
};
function thing(name: string, extra: Partial<WorldEntity> = {}) {
  return mover(name, [0n, 0n], { containment: { kind: "object", capacity: 3 }, ...extra });
}
function burned(state: WorldState, name: string): WorldState {
  return {
    ...state,
    elements: {
      fire: true,
      intervalMs: 1000n,
      integratedAt: 0n,
      water: [],
      covered: [],
      fuels: [{ id: name, material: "wood", sealed: [], declared: true, unburnable: false }],
      spilled: [],
      things: { [name]: { heat: "charred", wetness: "dry", ash: true } },
    },
  };
}
it("refuses either ash side of a clash in the words of a strike", async () => {
  const group = (name: string) => thing(name, { resource: { kind: "guard", quantity: 4 } });
  const { partition, pack } = await spatialFixture([group("red"), group("blue"), thing("key")]);
  const side = (objectId: string) => ({
    objectId,
    orders: [
      { id: "hold", force: 0, protection: 1, ground: 0, cover: 0, tiredness: 0, supplies: 0 },
    ],
  });
  const world: WorldBehaviorPolicy = {
    ...pack.pack.policy,
    amounts: {
      schemaVersion: 1,
      kinds: [
        {
          kind: "guard",
          one: "guard",
          many: "guards",
          mass: 1,
          splits: true,
          archetypeId: "fixture.object@1",
        },
      ],
      clashes: [{ id: "fight", spaceId, left: side("red"), right: side("blue") }],
    },
  };
  const clash = (state: WorldState) =>
    prepareClash(world, policy, { state, possessions: [] }, visitor, "fight");
  expect(clash(partition.state).ok).toBe(true);
  for (const name of ["red", "blue"]) {
    const state = burned(partition.state, name);
    const strike = visitorUseLimit(policy, { state, possessions: [] }, visitor, {
      toolId: id("key"),
      targetId: id(name),
      use: "strike",
    });
    expect(strike).toEqual({ ok: false, code: "unusable", reason: "Only ash remains." });
    expect(clash(state)).toEqual(strike);
  }
});

it("refuses watering with the plot's burned can for both holder and helper", async () => {
  const actorId = "helper",
    plotId = "bed";
  const { partition, pack } = await spatialFixture([
    thing("can", { resource: { kind: "water", quantity: 2 } }),
    thing("crop"),
    thing(actorId, {
      actor: {
        integratedAt: 0n as WorldState["simulationTime"],
        meters: [
          { name: "hunger", value: 0, remainder: 0n, perInterval: 0 },
          { name: "wetness", value: 0, remainder: 0n, perInterval: 0 },
        ],
      },
    }),
  ]);
  const world: WorldBehaviorPolicy = {
    ...pack.pack.policy,
    plots: {
      schemaVersion: 1,
      wetnessPerWaterUnit: 1,
      entries: [
        { id: plotId, name: "Bed", plantId: "crop", waterObjectId: "can", foodObjectId: "basket" },
      ],
    },
  };
  const full: WorldState = {
    ...partition.state,
    plots: [{ plotId, holderPersonaId: visitor.personaId, grants: [{ actorId, uses: ["water"] }] }],
  };
  const helper = (state: WorldState) =>
    plotsFamily.world!.refuses!(
      state,
      world,
      "plot.water",
      { actorId, plotId, fromObjectId: "can", quantity: 1 },
      actorId,
    );
  expect(helper(full)).toBeUndefined();
  const state = burned(full, "can");
  expect(
    decideVisitorPlot(world, state, visitor, { kind: "plot-water", plotId, quantity: 1 }),
  ).toEqual({ ok: false, code: "short", reason: "The vessel at Bed holds less than that." });
  const named = {
    ...visitor,
    equipment: (id: string) =>
      id === "can"
        ? { name: "Rain Jug", article: "a" }
        : { name: "Biscuit", proper: true as const },
  };
  expect(
    decideVisitorPlot(world, full, named, { kind: "plot-water", plotId, quantity: 3 }),
  ).toEqual({
    ok: false,
    code: "short",
    reason: "A Rain Jug at Bed holds less than that.",
  });
  expect(
    decideVisitorPlot(world, full, named, { kind: "plot-harvest", plotId, quantity: 1 }),
  ).toEqual({
    ok: false,
    code: "misplaced",
    reason: "Biscuit of Bed is not where it grows.",
  });
  expect(helper(state)).toBe("payload.quantity");
});

it("gives no keyhole hint for a carried burned key", async () => {
  const {
    partition: { state },
  } = await spatialFixture([thing("key")]);
  const tryDoor = (state: WorldState, possessions = held("key")) =>
    decideVisitorAction(
      policy,
      spaceId,
      { kind: "move", exit: "out" },
      { ...visitor, state, possessions },
    );
  expect(tryDoor(state)).toMatchObject({
    code: "fastened",
    reason: expect.stringContaining("Something you carry might fit the keyhole."),
  });
  const locked = tryDoor(burned(state, "key"));
  expect(locked).toMatchObject({
    code: "fastened",
    reason:
      "The way out will not give: a lock holds it. You see a keyhole. It does not give at all when you lean on it.",
  });
  expect(locked).toEqual(tryDoor(state, []));
});

it("loads a box with only the chair's 100 grams of ash", async () => {
  const wood = (mass: number) => ({
    mass,
    movable: true,
    material: "wood",
    shape: "box" as const,
    breakable: true,
  });
  // A wooden box bears ten times its own mass. Check both sides of 100 g.
  async function place(grams: number, mendedMass?: number) {
    const { partition } = await spatialFixture([
      thing("chair", {
        physics: wood(grams),
        ...(mendedMass !== undefined && {
          damage: { cause: "mend", step: "whole", mended: true, mass: mendedMass },
        }),
      }),
      thing("box", { physics: wood(10) }),
    ]);
    const state = burned(partition.state, "chair");
    const put = decideDamage(
      policy,
      { state, possessions: held("chair") },
      visitor,
      { kind: "placeInContainer", objectId: id("chair"), containerId: id("box") },
      "put" as EventId,
    );
    if (!put.ok) throw new Error(put.reason);
    return put;
  }
  const put = await place(10000);
  expect(put.changes).toEqual([]);
  expect(put.state.entities.find((t) => t.objectId === "chair")?.containment?.containerId).toBe(
    "box",
  );
  expect(thingMass(policy, put.state, id("chair"))).toBe(100);
  // Use the mended weight, rounding down before checking the load.
  const mended = await place(10100, 10099);
  expect(thingMass(policy, mended.state, id("chair"))).toBe(100);
  expect(mended.changes).toEqual([]);
  expect((await place(10100)).changes).toMatchObject([
    { objectId: "box", how: "load", to: "marked" },
  ]);
});

it("recalls a coin beside its burned box for pickup", async () => {
  const gone = body("bob");
  const coin = thing("coin");
  const { partition } = await spatialFixture([
    thing("box"),
    {
      ...coin,
      carriage: { spaceId, pose: coin.pose, last: gone.personaId, containerId: id("box") },
    },
  ]);
  const state = { ...partition.state, visitors: [body("ann"), { ...gone, spaceId: null }] };
  const recall = (state: WorldState) => decideRecall(policy, state, visitor, [], "coin");
  expect(recall(state)).toMatchObject({ ok: true, fact: { containerId: "box" } });
  const back = recall(burned(state, "box"));
  if (!back.ok) throw new Error(back.reason);
  expect(back.fact).toEqual({ kind: "recalled", objectId: "coin" });
  const landed = back.state.entities.find((t) => t.objectId === "coin");
  expect(landed?.spaceId).toBe(spaceId);
  expect(landed?.containment?.containerId).toBeUndefined();
  expect(
    decideVisitorMobility(policy, { state: back.state, possessions: [] }, visitor, {
      kind: "pickup",
      objectId: id("coin"),
    }),
  ).toMatchObject({ ok: true, possessions: held("coin") });
});

it("keeps the written name in a load sentence when the author declares no article", () => {
  const map = { ...policy, entities: [{ id: "box", name: "iBox Blue", description: "A box." }] };
  expect(sentenceName({ name: "iBox Blue" })).toBe("iBox Blue");
  expect(sentenceName({ name: "iBox Blue", article: "an" })).toBe("an iBox Blue");
  expect(sentenceName({ name: "Biscuit", proper: true })).toBe("Biscuit");
  expect(thingName(map, "box")).toBe("iBox Blue");
  expect(thingName(map, "box", true)).toBe("iBox Blue");
});
