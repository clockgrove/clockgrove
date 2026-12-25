// test-tier: 0
// test-seconds: 0.3
// test-claim: Characters answer a visitor's gifts, tending and requests by the pack's facts and
//   their own manner: a gift is kept or declined, a dog is fed, led and bandaged but climbs no
//   ladder, and an act asked for is done, declined or promised for later

import type { PrincipalId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState, type WorldState } from "@clockgrove/domain";
import { emptyVisitorSenses } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  decodeStoredPartitionDocument,
  executeWorldCommand,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const hall = "hall" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const label = (id: string) => ({ id, name: id, description: id });
const rules = Object.fromEntries(
  ["pickup", "drop", "give", "moveWithinSpace", "crossSpace"].map((act) => [act, "allow"]),
);
const HELD = ["glass", "stone", "ham", "bread", "rope", "rag"];
const policy = {
  carrying: true,
  entrySpaceId: hall,
  spaces: [
    {
      ...label(hall),
      exits: [
        { name: "north", to: "yard" },
        { name: "up", to: "loft", way: { climb: true } },
      ],
    },
    { ...label("yard"), exits: [{ name: "south", to: hall }] },
    { ...label("loft"), exits: [{ name: "down", to: hall }] },
  ],
  entities: [
    ...[...HELD, "dog"].map(label),
    {
      ...label("keeper"),
      manner: { wants: ["glass"], keeps: ["lamp"], heeds: ["go", "take", "give"] },
    },
    label("lamp"),
  ],
  mobility: {
    bindings: [
      { policyId: "carry", policyVersion: "1", scopeType: "world", scopeId: "world", rules },
    ],
    archetypes: [...HELD, "lamp"].map((id) => ({ id: `${id}-kind`, mobility: "world" })),
    acceptsGifts: ["keeper"],
  },
};
const facts = [
  { subject: "ham", fact: "food", value: "meat" },
  { subject: "ham", fact: "feeds", value: 3000 },
  { subject: "bread", fact: "food", value: "bread" },
  { subject: "rope", fact: "serves", value: "lead" },
  { subject: "rag", fact: "serves", value: "bandage" },
  { subject: "dog-kind", fact: "eats", value: ["meat"] },
  { subject: "dog-kind", fact: "led", value: "comes" },
  { subject: "dog-kind", fact: "hands", value: 0 },
];
const spaceDefinitions = ["hall", "yard", "loft"].map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: `${id}-floor` },
}));
const frame = ({ frame: { frameId } }: (typeof spaceDefinitions)[number]) => ({
  frameId,
  version: 1,
  dimensions: 2,
  unit: { name: "millimetre", fractionalDigits: 0 },
  axes: {
    axes: [
      { name: "x", positiveDirection: "east" },
      { name: "y", positiveDirection: "north" },
    ],
  },
  origin: [0n, 0n],
  gravity: { kind: "constant-vector", vector: [0n, -9800n] },
});
const thing = (objectId: string, more: object = {}) => ({
  objectId,
  spaceId: hall,
  archetypeId: `${objectId}-kind@1`,
  pose: { frameId: "hall-floor", frameVersion: 1, coordinates: [0n, 0n] },
  containment: { kind: "object", capacity: 1 },
  ...more,
});
const needs = {
  hunger: 5000,
  wetness: 0,
  integratedAt: 100n,
  hungerRemainder: 0n,
  wetnessRemainder: 0n,
};
const world = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: spaceDefinitions.map(frame),
  entities: [
    ...[...HELD, "lamp"].map((id) => thing(id)),
    thing("dog", { needs, useCondition: { mark: 2, damageEventId: "bite" } }),
    thing("keeper", { conversationMode: "cognitive" }),
  ].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)),
} as never);
const behavior = {
  version: "1",
  decisionIntervalMs: 1000n,
  hungerPerInterval: 0,
  wetnessPerInterval: 0,
  dryingPerInterval: 0,
};

/** One command of Ada's, who holds what `carries` names, and the world it leaves. */
async function live(type: string, payload: object, state = world, carries = HELD) {
  const request = fixtureRequest(
    { ...FIXTURE_SCOPE, ...visitor, spaceId: hall } as never,
    type,
    [],
  );
  const identity = { ...visitor, worldMembershipId: "member" };
  const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
  const held = (objectId: string, holder: object) => ({ objectId, holder });
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      authorization: { ...request.authorization, ...caller },
      authorityDecision: {
        ...request.authorityDecision,
        inputs: {
          ...request.authorityDecision.inputs,
          ...caller,
          ...identity,
          grants: ["runtime:world-command"],
        },
      },
      command: {
        ...request.command,
        type,
        expected: { partitionRevision: state.revision },
        attribution: { ...request.command.attribution, ...identity, effectiveActorId: "ada" },
        payload: { schemaVersion: 1, ...payload },
      },
    } as never,
    {
      visitors: { policy, contentHash: "pack", spaceDefinitions, facts },
      behavior: { behaviorFor: async () => ({ contentHash: "pack", policy: behavior }) as never },
      journal: {
        async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
          append = step({
            document: { state, randomState: "untouched", schedules: [] },
            schedules: [],
            coveredHeadSequence: 0n,
            revision: state.revision,
            packContentHash: "pack",
            visitorAnchor: hall,
            visitorSenses: emptyVisitorSenses,
            holdings: {
              possessions: [
                ...carries.map((id) => held(id, { kind: "persona", personaId: "ada" })),
                held("lamp", { kind: "character", objectId: "keeper" }),
              ],
              presentPersonas: [],
            },
          } as never);
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  const result = append.stableResult as {
    refusal?: { code: string; reason: string };
    answer?: { outcome: string; reason?: string };
  };
  const next = append.state && decodeStoredPartitionDocument(append.state).state;
  return {
    refusal: result.refusal && [result.refusal.code, result.refusal.reason],
    answer: result.answer,
    types: append.events.map((event) => event.type),
    state: next ?? state,
    of: (id: string) => next?.entities.find(({ objectId }) => objectId === id),
  };
}
const tend = (use: string, toolId: string, targetId: string, state?: WorldState) =>
  live("visitor.use", { toolId, targetId, use }, state);
const give = (objectId: string) =>
  live("visitor.mobility", {
    action: { kind: "give", objectId, recipient: { kind: "character", objectId: "keeper" } },
  });
const ask = (action: object, characterId = "keeper", state?: WorldState) =>
  live("visitor.ask", { characterId, action }, state);
const with_ = (objectId: string, more: object) =>
  createWorldState({
    ...world,
    entities: world.entities.map((e) => (e.objectId === objectId ? { ...e, ...more } : e)),
  } as never);

it("gives a held thing to a character, who keeps it or declines by its own wants", async () => {
  expect((await give("glass")).refusal).toBeUndefined();
  expect((await give("stone")).refusal).toEqual([
    "gift-refused",
    "The keeper does not want the stone.",
  ]);
});

it("shows, feeds, leads and bandages by the thing's facts and the body's", async () => {
  expect((await tend("show", "stone", "keeper")).refusal).toBeUndefined();

  const fed = await tend("feed", "ham", "dog");
  expect(fed.of("dog")?.needs?.hunger).toBe(2000);
  expect(fed.of("ham")?.useCondition).toMatchObject({ consumed: true });
  expect((await tend("feed", "bread", "dog")).refusal).toEqual([
    "declined",
    "The dog does not eat bread.",
  ]);
  expect((await tend("feed", "stone", "dog")).refusal?.[0]).toBe("tool-unsupported");

  const bound = await tend("bind", "rag", "dog");
  expect(bound.of("dog")?.useCondition).toMatchObject({ mark: 2, bound: true });
  expect((await tend("bind", "rag", "keeper")).refusal?.[0]).toBe("no-wound");
});

it("leads a dog from room to room, but not up a ladder, and leads nobody whose kind balks", async () => {
  expect((await tend("lead", "rope", "keeper")).refusal?.[0]).toBe("declined");
  const { state } = await tend("lead", "rope", "dog");
  const north = await live("visitor.move", { exit: "north" }, state, ["rope"]);
  expect(north.of("dog")).toMatchObject({ spaceId: "yard", pose: { frameId: "yard-floor" } });
  expect((await live("visitor.move", { exit: "up" }, state, ["rope"])).refusal).toEqual([
    "will-not-climb",
    expect.stringContaining("The dog has no hands to climb up with."),
  ]);
  expect((await live("visitor.move", { exit: "up" }, world, ["rope"])).refusal).toBeUndefined();
});

it("asks a character for an act it does, declines or does later, and is told which", async () => {
  const gone = await ask({ kind: "go", exit: "north" });
  expect(gone.answer).toEqual({ characterId: "keeper", outcome: "done" });
  // What it carries goes with it.
  expect([gone.of("keeper")?.spaceId, gone.of("lamp")?.spaceId]).toEqual(["yard", "yard"]);

  const lamp = { kind: "give", objectId: "lamp", recipient: { kind: "persona", personaId: "ada" } };
  expect((await ask(lamp)).refusal).toEqual([
    "declined",
    "The keeper will not part with the lamp.",
  ]);
  expect((await ask({ kind: "drop", objectId: "lamp" })).refusal?.[0]).toBe("declined");
  expect((await ask({ kind: "go", exit: "north" }, "dog")).refusal?.[0]).toBe("declined");

  const resting = with_("keeper", { needs, selectedAction: { kind: "rest" } });
  const later = await ask({ kind: "go", exit: "north" }, "keeper", resting);
  expect(later.answer).toMatchObject({
    outcome: "later",
    reason: "The keeper is resting, and will go after that.",
  });
  expect(later.of("keeper")?.spaceId).toBe(hall);
  expect(later.state.promises).toMatchObject([{ promisorId: "keeper", deadline: 300_100n }]);
  expect(later.types).toContain("social.promised");
  // Its word is given: it takes on nothing else until it has gone.
  expect((await ask({ kind: "go", exit: "north" }, "keeper", later.state)).refusal?.[1]).toContain(
    "has promised to go somewhere",
  );
});
