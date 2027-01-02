// test-tier: 0
// test-seconds: 1
// test-claim: A visitor can tie either end inside an open chest on the floor, and a closed lid explains the refusal.
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  afterFastening,
  decideFastening,
  decideVisitorMobility,
  emptyVisitorSenses,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const spaceId = "zone" as SpaceId;
const chest = "chest" as ObjectId;
const bell = "bell" as ObjectId;
const personaId = "ada" as WorldPersonaId;
const visitor = {
  spaceId,
  personaId,
  presentPersonas: [personaId],
  roles: [],
  senses: emptyVisitorSenses,
};
const policy = {
  entrySpaceId: spaceId,
  spaces: [{ id: spaceId, name: "Hall", description: "Here.", exits: [] }],
  spaceDefinitions: [{ id: spaceId, version: 1, parent: null }],
  entities: ["post", bell, chest].map((id) => ({ id, name: id, description: id })),
  mobility: {
    archetypes: [
      { id: "fixture.object", mobility: "world" },
      { id: "chest", mobility: "world", container: { open: true } },
    ],
    acceptsGifts: [],
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "fixture",
        rules: { moveWithinSpace: "allow", pickup: "allow", removeFromContainer: "allow" },
      },
    ],
  },
  fastenings: [
    {
      id: "tie",
      kind: "chain",
      on: { entityId: "post" },
      to: bell,
      fastened: false,
      withstands: 90,
    },
    { id: "lid", kind: "latch", on: { entityId: chest }, fastened: false, withstands: 90 },
  ],
} as const;
const reverse = {
  ...policy,
  fastenings: [
    { ...policy.fastenings[0], on: { entityId: bell }, to: "post" },
    policy.fastenings[1],
  ],
} as const;

async function room() {
  const { partition } = await spatialFixture([
    mover("post", [0n, 0n], { containment: { kind: "object", capacity: 1 } }),
    mover(chest, [0n, 0n], {
      archetypeId: "chest@1",
      containment: { kind: "object", capacity: 3 },
    }),
    mover(bell, [0n, 0n], { containment: { kind: "object", capacity: 1, containerId: chest } }),
  ]);
  return { state: partition.state, possessions: [] };
}
const lift = { kind: "pickup", objectId: chest } as const;
const withdraw = { kind: "removeFromContainer", objectId: bell, containerId: chest } as const;
const tie = { kind: "fasten", target: "post" } as const;

it("holds the bell and its chest when tied from either end", async () => {
  const current = await room();
  expect(decideVisitorMobility(policy, current, visitor, withdraw).ok).toBe(true);
  const carried = decideVisitorMobility(policy, current, visitor, lift);
  if (!carried.ok) throw Error(carried.reason);
  for (const map of [policy, reverse]) {
    const target = map.fastenings[0].on.entityId;
    expect(decideFastening(map, carried, visitor, { ...tie, target })).toMatchObject({
      ok: false,
      code: "apart",
    });
    const result = decideFastening(map, current, visitor, { ...tie, target });
    if (!result.ok || !result.change) throw Error(result.ok ? "No change" : result.reason);
    expect(result.change).toEqual({ latch: { id: "tie", condition: "fastened" } });
    const tied = { ...current, state: afterFastening(current.state, result.change) };
    for (const act of [withdraw, lift]) {
      expect(decideVisitorMobility(map, tied, visitor, act)).toMatchObject({
        ok: false,
        code: "fastened",
        reason: "A chain holds it to post.",
      });
    }
  }
});

it("explains the closed chest for fastening just as for withdrawal", async () => {
  const current = await room();
  const close = decideFastening(policy, current, visitor, { kind: "fasten", target: chest });
  if (!close.ok || !close.change) throw Error("Could not close the chest");
  const shut = { ...current, state: afterFastening(current.state, close.change) };
  const reason = "Open chest first. A latch holds it shut.";
  expect(decideVisitorMobility(policy, shut, visitor, withdraw)).toMatchObject({
    ok: false,
    code: "inaccessible",
    reason,
  });
  const known = { ...visitor, issued: new Map([["my-bell", bell]]) };
  expect(decideFastening(reverse, shut, known, { ...tie, target: "my-bell" })).toEqual({
    ok: false,
    code: "unknown-target",
    reason,
  });
  expect(decideFastening(policy, shut, visitor, tie)).toEqual({ ok: false, code: "apart", reason });
});
