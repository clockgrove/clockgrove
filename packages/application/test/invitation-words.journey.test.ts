// test-tier: 0
// test-seconds: 0
// test-claim: An invitation list chosen from a player's words is written only while the invitations
//   are the ones it was chosen on; one another owner changed since is refused and left as it is.

import type { PrincipalId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { emptyVisitorSenses } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { executeWorldCommand, type WorldCommandAppend } from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const spaceId = "plot" as SpaceId;
const room = "lot";
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };

/** Ada invites Bo on a list that held `listed`, into a room whose invitations are now `now`. */
async function invite(listed: readonly string[], now: readonly string[]) {
  const state = createWorldState({
    schemaVersion: 1,
    tenantId: "tenant",
    worldId: "world",
    timelineId: "live",
    partitionId: "partition",
    revision: 7n,
    simulationTime: 100n,
    weather: { rainIntensity: 0 },
    spatialFrames: [
      {
        frameId: "floor",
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
      },
    ],
    entities: [],
    commons: {
      owners: [{ spaceId: room, personaIds: ["ada", "cy"] }],
      rooms: [
        {
          spaceId: room,
          fromSpaceId: spaceId,
          exit: "door",
          returnExit: "out",
          name: "Snug",
          description: "A warm nook.",
          entry: "invited",
          admitted: now,
        },
      ],
      consumed: [],
      objects: [],
      settings: [],
      proposals: [],
      made: 0,
      proposed: 0,
    },
  } as never);
  const request = fixtureRequest({ ...FIXTURE_SCOPE, ...visitor, spaceId } as never, "invite", []);
  const identity = { ...visitor, worldMembershipId: "member" };
  const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      visitorInvited: { spaceId: room, personaIds: listed },
      authorization: { ...request.authorization, ...caller },
      authorityDecision: {
        ...request.authorityDecision,
        inputs: {
          ...request.authorityDecision.inputs,
          ...caller,
          ...identity,
          roles: ["builder"],
          grants: ["runtime:world-command"],
        },
      },
      command: {
        ...request.command,
        type: "visitor.commons",
        attribution: { ...request.command.attribution, ...identity, effectiveActorId: "ada" },
        payload: {
          schemaVersion: 1,
          action: { kind: "access", spaceId: room, entry: "invited", admit: [...listed, "bo"] },
        },
      },
    } as never,
    {
      visitors: {
        policy: {
          entrySpaceId: spaceId,
          spaces: [spaceId, room].map((id) => ({ id, name: id, description: id, exits: [] })),
          entities: [],
          commons: {
            builderRoles: ["builder"],
            residentRoles: ["builder"],
            claimable: [spaceId],
            lots: [room],
            materials: [],
            recipes: [],
            settings: [],
            quorum: 1,
          },
        },
        contentHash: "pack",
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
            visitorAnchor: spaceId,
            visitorSenses: emptyVisitorSenses,
            holdings: { possessions: [], presentPersonas: [] },
          } as never);
          return { value: append.stableResult, events: [], projectionDelta: null };
        },
      },
    } as never,
  );
  return append;
}

it("writes a chosen invitation list only on the invitations it was chosen on", async () => {
  expect((await invite(["gone"], ["gone"])).events).toMatchObject([
    { payload: { fact: { action: "access", admitted: ["bo", "gone"] } } },
  ]);
  // Another owner took the absent guest's invitation back: the saved list would give it again.
  for (const now of [[], ["gone", "new"]])
    expect(await invite(["gone"], now)).toMatchObject({
      events: [],
      stableResult: { status: "refused", refusal: { code: "scene-changed" } },
    });
});
