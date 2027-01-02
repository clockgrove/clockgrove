// test-tier: 0
// test-seconds: 0.5
// test-claim: A temporary handoff respects a resident's answer, ties, shared loads, hands and strength, and returns at current weight.

import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { characterHolder } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  decideHoldFor,
  decideVisitorMobility,
  endHoldFor,
  type MobilityState,
} from "../src/index.js";
import { emptyVisitorSenses } from "../src/visitor/knowledge.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const ada = { kind: "persona", personaId: "ada" as WorldPersonaId } as const;
const bo = { kind: "persona", personaId: "bo" as WorldPersonaId } as const;
const jo = characterHolder("jo" as ObjectId);
const bag = "bag" as ObjectId;
const beam = "beam" as ObjectId;
const jug = "jug" as ObjectId;
const stone = "stone" as ObjectId;
const spaceId = "zone" as SpaceId;
const visitor = {
  personaId: ada.personaId,
  spaceId,
  roles: [],
  senses: emptyVisitorSenses,
  presentPersonas: [bo.personaId],
};
const named = (id: string) => ({ id, name: id, description: id });
const policy = {
  entrySpaceId: spaceId,
  spaces: [{ ...named(spaceId), exits: [] }],
  spaceDefinitions: [{ id: spaceId, version: 1, parent: null }],
  entities: [
    named(jug),
    named(bag),
    named(beam),
    named(stone),
    { ...named("jo"), manner: { heeds: ["hold"] } },
    named("lee"),
  ],
  carrying: true,
  facts: [
    { subject: bag, fact: "mass", value: 13000 },
    { subject: jug, fact: "mass", value: 8000 },
    { subject: stone, fact: "mass", value: 8000 },
    { subject: beam, fact: "size", value: "two-person" },
    { subject: beam, fact: "people", value: 2 },
  ],
  mobility: {
    archetypes: [{ id: "fixture.object", mobility: "world", container: { open: true } }],
    acceptsGifts: [],
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "fixture",
        rules: {
          pickup: "allow",
          give: "allow",
          placeInContainer: "allow",
          moveWithinSpace: "allow",
        },
      },
    ],
  },
} as const;

it("hands over only a free load and weighs the contents again on return", async () => {
  const fixture = await spatialFixture([
    ...[bag, beam, stone, jug].map((id) =>
      mover(id, [0n, 0n], { containment: { kind: "object", capacity: 2 } }),
    ),
    ...["jo", "lee"].map((id) => mover(id, [0n, 0n], { conversationMode: "cognitive" })),
  ]);
  const room: MobilityState = { state: fixture.partition.state, possessions: [] };
  const held = decideVisitorMobility(policy, room, visitor, { kind: "pickup", objectId: bag });
  if (!held.ok) throw Error(held.reason);
  const ask = (map: Parameters<typeof decideHoldFor>[0], current: MobilityState = held) =>
    decideHoldFor(map, current, visitor, bag, jo);
  const refusal = { help: ["hold"], line: "I am on watch." } as const;
  expect(
    ask({
      ...policy,
      entities: policy.entities.map((e) =>
        e.id === "jo" ? { ...e, manner: { heeds: ["hold"], declines: refusal } } : e,
      ),
    }),
  ).toMatchObject({ ok: false, code: "declined", reason: "I am on watch. Ask someone else here." });
  expect(
    ask({
      ...policy,
      facts: [...policy.facts, { subject: "fixture.object", fact: "strength", value: "weak" }],
    }),
  ).toMatchObject({
    ok: false,
    code: "too-much",
    reason:
      "The helper could not bear the weight of it. Try freeing their hands, lightening the load or asking someone else.",
  });
  const lifting = {
    ...held,
    state: {
      ...held.state,
      lifts: [
        {
          objectId: beam,
          people: 2,
          asked: [],
          bearers: [jo, characterHolder("lee" as ObjectId)],
          up: true,
        },
      ],
    },
  };
  expect(ask(policy, lifting)).toMatchObject({
    ok: false,
    code: "too-much",
    reason:
      "The helper has no hands free for it. Try freeing their hands, lightening the load or asking someone else.",
  });
  expect(decideHoldFor(policy, lifting, visitor, beam, bo)).toMatchObject({
    ok: false,
    code: "unavailable",
    reason: "That is being carried by several people. Choose something you carry alone.",
  });
  expect(
    ask({
      ...policy,
      fastenings: [
        {
          id: "tie",
          kind: "chain",
          on: { entityId: bag },
          to: beam,
          fastened: true,
          withstands: 90,
        },
      ],
    }),
  ).toMatchObject({
    ok: false,
    code: "fastened",
    reason: "A chain holds it to beam. Release the fastening first.",
  });
  const { carrying: _carrying, ...alone } = policy;
  expect(ask({ ...alone, facts: [{ subject: bag, fact: "people", value: 2 }] })).toMatchObject({
    ok: false,
    code: "too-much",
    reason: "It takes 2 to lift. Ask for a lift together instead.",
  });
  const resident = ask(policy);
  if (!resident.ok) throw Error(resident.reason);
  expect(resident.possessions).toEqual([{ objectId: bag, holder: jo }]);
  expect(endHoldFor(policy, resident, bag, jo, visitor)).toMatchObject({
    outcome: "returned",
    possessions: [{ objectId: bag, holder: ada }],
  });
  expect(
    endHoldFor(policy, resident, bag, jo, { ...visitor, spaceId: "yard" as SpaceId }),
  ).toMatchObject({ outcome: "set-down", possessions: [] });
  expect(endHoldFor(policy, resident, bag, jo)).toMatchObject({
    outcome: "set-down",
    possessions: [],
  });
  expect(endHoldFor(policy, held, bag, jo, visitor)).toMatchObject({
    outcome: "lost",
    possessions: [{ objectId: bag, holder: ada }],
  });
  const friend = decideHoldFor(policy, held, visitor, bag, bo);
  if (!friend.ok) throw Error(friend.reason);
  expect(friend.possessions).toEqual([{ objectId: bag, holder: bo }]);
  const handsFull = {
    ...policy,
    facts: [...policy.facts, { subject: jug, fact: "size", value: "armful" }],
  };
  const occupied = decideVisitorMobility(
    handsFull,
    held,
    { ...visitor, personaId: bo.personaId },
    { kind: "pickup", objectId: jug },
  );
  if (!occupied.ok) throw Error(occupied.reason);
  expect(decideHoldFor(handsFull, occupied, visitor, bag, bo)).toMatchObject({
    ok: false,
    code: "too-much",
    reason:
      "The helper has no hands free for it. Try freeing their hands, lightening the load or asking someone else.",
  });
  const laden = decideVisitorMobility(policy, friend, visitor, { kind: "pickup", objectId: jug });
  if (!laden.ok) throw Error(laden.reason);
  expect(endHoldFor(policy, laden, bag, bo, visitor).outcome).toBe("returned");
  const packed = decideVisitorMobility(
    policy,
    laden,
    { ...visitor, personaId: bo.personaId },
    { kind: "placeInContainer", objectId: stone, containerId: bag },
  );
  if (!packed.ok) throw Error(packed.reason);
  expect(endHoldFor(policy, packed, bag, bo, visitor)).toMatchObject({
    outcome: "set-down",
    possessions: [{ objectId: jug, holder: ada }],
  });
});
