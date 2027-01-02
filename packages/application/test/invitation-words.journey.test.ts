// test-tier: 0
// test-seconds: 0
// test-claim: An invitation list chosen from a player's words, or the taking back of every
//   invitation, is written only while the invitations are the ones it was chosen on; one another
//   owner changed since is refused and left as it is. Tending the place they own and stand in, and
//   giving it up from anywhere, are offered to an owner's words and to nobody else's.

import type { PrincipalId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { emptyVisitorSenses } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { executeWorldCommand, type WorldCommandAppend } from "../src/index.js";
import { commonsFamily } from "../src/visitor/families/commons.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const spaceId = "plot" as SpaceId;
const room = "lot";
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };

const policy = {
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
};

/** The world while `admitted` are invited into the room Ada and Cy own. */
function inviting(admitted: readonly string[]) {
  return createWorldState({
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
          admitted,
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
}

/** Ada's act `chosen` while `listed` were invited, played once `now` are. */
async function play(
  chosen: "invite Bo" | "take all back",
  listed: readonly string[],
  now: readonly string[],
) {
  const all = chosen === "take all back";
  const offered = commonsFamily
    .offers({
      act: { request: { authorityDecision: { inputs: { roles: ["builder"] } } } },
      policy,
      state: inviting(listed),
      people: [{ id: "bo", name: "Bo", description: "a guest" }],
      personaId: "ada",
      spaceId,
    } as never)
    .find(({ act, asks }) => act.kind === "access" && (all ? act.admit === "" : asks?.admit));
  if (!offered) throw new Error(`${chosen} is not listed`);
  const { action } = offered.payload as { action: object };
  const state = inviting(now);
  const request = fixtureRequest({ ...FIXTURE_SCOPE, ...visitor, spaceId } as never, "invite", []);
  const identity = { ...visitor, worldMembershipId: "member" };
  const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
  let append!: WorldCommandAppend;
  await executeWorldCommand(
    {
      ...request,
      visitorInvited: offered.invited,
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
          action: all ? action : { ...action, admit: [...listed, "bo"] },
        },
      },
    } as never,
    {
      visitors: {
        policy,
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
  expect((await play("invite Bo", ["gone"], ["gone"])).events).toMatchObject([
    { payload: { fact: { action: "access", admitted: ["bo", "gone"] } } },
  ]);
  expect((await play("take all back", ["gone"], ["gone"])).events).toMatchObject([
    { payload: { fact: { action: "access", admitted: [] } } },
  ]);
  // Another owner took the absent guest's invitation back, or gave a new one: the act would undo it.
  for (const chosen of ["invite Bo", "take all back"] as const)
    for (const now of [[], ["gone", "new"]])
      expect(await play(chosen, ["gone"], now)).toMatchObject({
        events: [],
        stableResult: { status: "refused", refusal: { code: "scene-changed" } },
      });
});

it("offers an owner's words tending where they stand and giving a place up", () => {
  const offered = (personaId: string, standing: string) =>
    commonsFamily
      .offers({
        act: { request: { authorityDecision: { inputs: { roles: ["builder"] } } } },
        policy,
        state: inviting([]),
        people: [],
        personaId,
        spaceId: standing,
      } as never)
      .map(({ act }) => act)
      .filter(({ kind }) => kind === "keep" || kind === "release");
  const release = { kind: "release", spaceId: room };
  expect(offered("ada", room)).toEqual([{ kind: "keep" }, release]);
  expect(offered("ada", spaceId)).toEqual([release]);
  expect(offered("bo", room)).toEqual([]);
});
