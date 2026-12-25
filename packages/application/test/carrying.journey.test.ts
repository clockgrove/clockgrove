// test-tier: 0
// test-seconds: 0.1
// test-claim: A live visitor is weighed by the installed pack's facts: a heavy load cannot squeeze
//   through a tight way, its crossing is recorded as laden, and a handless character's kind refuses
//   a gift

import type { PrincipalId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { emptyVisitorSenses, type VisitorMap } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  decodeVisitorTransition,
  executeWorldCommand,
  type WorldCommandAppend,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const hall = "hall" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const label = (id: string) => ({ id, name: id, description: id });
const allow = "allow" as const;
const policy: VisitorMap = {
  carrying: true,
  entrySpaceId: hall,
  spaces: [
    {
      ...label(hall),
      exits: [
        { name: "north", to: "yard" },
        { name: "east", to: "store", way: { width: "tight" } },
      ],
    },
    { ...label("yard"), exits: [{ name: "south", to: hall }] },
    { ...label("store"), exits: [{ name: "west", to: hall }] },
  ],
  entities: [label("glass"), label("keeper")],
  mobility: {
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: {
          pickup: allow,
          drop: allow,
          give: allow,
          moveWithinSpace: allow,
          crossSpace: allow,
          placeInContainer: allow,
          removeFromContainer: allow,
        },
      },
    ],
    archetypes: [{ id: "glass-kind", mobility: "world" }],
    acceptsGifts: ["keeper"],
  },
};
// The pack's plain facts: a weak visitor, a 9 kg glass, and a keeper whose kind has no hands.
const facts = [
  { subject: "visitor", fact: "strength", value: "weak" },
  { subject: "glass", fact: "mass", value: 9000 },
  { subject: "keeper-kind", fact: "hands", value: 0 },
];
const spaceDefinitions = ["hall", "yard", "store"].map((id) => ({
  id,
  version: 1,
  parent: null,
  frame: { frameId: `${id}-floor` },
}));
const frame = (frameId: string) => ({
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
const pose = { frameId: "hall-floor", frameVersion: 1, coordinates: [0n, 0n] };
const state = createWorldState({
  schemaVersion: 1,
  tenantId: "tenant",
  worldId: "world",
  timelineId: "live",
  partitionId: "partition",
  revision: 7n,
  simulationTime: 100n,
  weather: { rainIntensity: 0 },
  spatialFrames: spaceDefinitions.map(({ frame: { frameId } }) => frame(frameId)),
  entities: [
    {
      objectId: "glass",
      spaceId: hall,
      archetypeId: "glass-kind@1",
      pose,
      containment: { kind: "object", capacity: 1 },
      heldBy: { kind: "persona", personaId: visitor.personaId },
    },
    {
      objectId: "keeper",
      spaceId: hall,
      archetypeId: "keeper-kind@1",
      pose,
      conversationMode: "cognitive",
    },
  ],
  visitors: [
    {
      ...visitor,
      worldMembershipId: "member",
      spaceId: hall,
      placedBy: "joined",
      turn: 1,
      discoveries: [],
      crossings: [],
    },
  ],
} as never);

/** One live visitor command through the world command path, Ada holding the glass in the hall. */
async function live(type: string, payload: object, withFacts = true) {
  const request = fixtureRequest(
    { ...FIXTURE_SCOPE, ...visitor, spaceId: hall } as never,
    type,
    [],
  );
  const identity = { ...visitor, worldMembershipId: "member" };
  const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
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
      visitors: {
        policy,
        contentHash: "pack",
        spaceDefinitions,
        ...(withFacts && { facts }),
      },
      behavior: {
        behaviorFor: async () => ({ contentHash: "pack", policy: { version: "1" } }) as never,
      },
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
              possessions: [{ objectId: "glass", holder: { kind: "persona", personaId: "ada" } }],
              presentPersonas: [],
            },
          } as never);
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  return append;
}

const refusal = (append: WorldCommandAppend) => append.stableResult;

it("weighs a live visitor by the pack's facts on the ways they take and the gifts they give", async () => {
  // The facts reach the live rule: the 9 kg glass is heavy for a weak body, too laden to squeeze.
  expect(refusal(await live("visitor.move", { exit: "east" }))).toEqual({
    status: "refused",
    refusal: {
      code: "too-laden",
      path: "payload",
      reason:
        "You are too heavily laden to squeeze through east. You could put down the glass first.",
    },
  });
  // Without them the glass weighs nothing and the tight way lets an ordinary body through.
  expect((await live("visitor.move", { exit: "east" }, false)).outcome).not.toBe("rejected");

  // Heavily laden, the crossing is loud, and its witnesses' record says so.
  const moved = await live("visitor.move", { exit: "north" });
  const crossing = moved.events.find(({ type }) => type === "VisitorTransition")!;
  expect(decodeVisitorTransition(crossing)).toMatchObject({
    kind: "moved",
    exit: "north",
    laden: true,
    departures: ["keeper"],
  });
  expect(
    (await live("visitor.move", { exit: "north" }, false)).events.find(
      ({ type }) => type === "VisitorTransition",
    )?.payload,
  ).not.toHaveProperty("laden");

  // A character follows the same rule: the keeper's kind has no hands to take the glass.
  const gift = {
    action: {
      kind: "give",
      objectId: "glass",
      recipient: { kind: "character", objectId: "keeper" },
    },
  };
  expect(refusal(await live("visitor.mobility", gift))).toEqual({
    status: "refused",
    refusal: {
      code: "too-much",
      path: "payload",
      reason: "They cannot carry the glass as well. You could keep it instead.",
    },
  });
});
