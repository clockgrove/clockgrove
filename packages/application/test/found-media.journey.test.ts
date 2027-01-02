// test-tier: 0
// test-seconds: 0
// test-claim: A character learns found media only by perceiving its recorded play, live and rebuilt
//   alike with no model call

import type { PrincipalId, SpaceId, StreamId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { emptyVisitorSenses, type VisitorMap } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  encodePartitionState,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JOURNAL_EVENT_TYPES,
  JournalRangeReader,
  mediaReceipt,
  physicalSources,
  rebuildActorCognition,
  replayWithdrawn,
  shownWithout,
  VISITOR_PLAY,
  type WorldCommandAppend,
  type WorldPerceptionPolicy,
  withdrawThing,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const spaceId = "room" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const transcript = "The key is under the third stone.";
const map: VisitorMap = {
  entrySpaceId: spaceId,
  spaces: [{ id: spaceId, name: "Room", description: "A room", exits: [] }],
  entities: [
    {
      id: "tape",
      name: "Tape",
      description: "A cassette",
      media: { kind: "recording", transcript, assetId: "fixture.tape-audio" },
    },
  ],
};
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
  entities: [
    ["tape", spaceId, 0n],
    ["witness", spaceId, 0n],
    ["away", "hall", 1_000_000_000n],
  ].map(([objectId, space, x]) => ({
    objectId,
    spaceId: space,
    archetypeId: "fixture.object@1",
    pose: { frameId: "floor", frameVersion: 1, coordinates: [x, 0n] },
    physics: { mass: 500, material: "oak", shape: "box", movable: true, breakable: false },
  })),
} as never);
const perception = {
  policyVersion: "senses@1",
  actors: ["away", "witness"],
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "sound", range: 1 }],
    viewers: [],
    subscribers: [],
    attention: [],
    occlusions: [],
    access: [],
  },
} as unknown as WorldPerceptionPolicy;
function unexpected(): never {
  throw new Error("Unexpected I/O or model call");
}

async function play(target: string, policy: VisitorMap = map) {
  const request = fixtureRequest({ ...FIXTURE_SCOPE, ...visitor, spaceId } as never, "play", []);
  const identity = { ...visitor, worldMembershipId: "member" };
  const caller = { callerKind: "person", authentication: { method: "issuer-token" } };
  const document = { state, randomState: "untouched", schedules: [] };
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
        type: VISITOR_PLAY,
        attribution: { ...request.command.attribution, ...identity, effectiveActorId: "ada" },
        payload: { schemaVersion: 1, target },
      },
    } as never,
    {
      visitors: { policy, contentHash: "pack" },
      behavior: {
        behaviorFor: async () => ({ contentHash: "pack", policy: { version: "1" } }) as never,
      },
      perception: { policyFor: async () => perception },
      journal: {
        async executeWorldCommand(_: unknown, step: (locked: never) => WorldCommandAppend) {
          append = step({
            document,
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
  return { append, commandId: request.command.commandId };
}

it("lets a character learn found media only by perceiving it, live and rebuilt alike", async () => {
  expect(JOURNAL_EVENT_REGISTRY.entries).toContainEqual({
    type: "visitor.media",
    schemaVersion: 2,
  });
  expect(JOURNAL_EVENT_TYPES).toContain("visitor.media");
  const refused = (await play("Lamp")).append;
  expect(refused).toMatchObject({ outcome: "rejected", visitorDenial: "unknown-target" });
  expect(refused.events).toEqual([]);

  const { append, commandId } = await play("Tape");
  expect(append.projectionDelta).toBeNull();
  expect(append.stableResult).toMatchObject({ status: "committed", revision: "7", eventCount: 1 });
  expect(
    append.events.map(({ type, privacyClass, payload }) => ({ type, privacyClass, payload })),
  ).toEqual([
    {
      type: "visitor.media",
      privacyClass: "public_scene",
      payload: {
        objectId: "tape",
        spaceId,
        kind: "recording",
        text: transcript,
        assetId: "fixture.tape-audio",
      },
    },
  ]);
  const page = append.events.map((event) => ({ ...event, commandId, partitionSequence: 1n }));
  expect(mediaReceipt(page[0] as never).payload).toEqual({ kind: "recording" });
  const live = append.perceptions?.perceptions ?? [];
  const sourceEventId = page[0]!.eventId;

  // The snapshot before the play is older than the play: replay perceives at the event's time.
  const earlier = createWorldState({ ...state, simulationTime: 90n } as never);
  async function rebuild(actorId: string) {
    const baseline = { state: earlier, coveredPartitionSequence: 0n };
    return rebuildActorCognition(
      {
        tenantId: state.tenantId,
        principalId: visitor.principalId,
        privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
      },
      state,
      perception,
      actorId,
      1n,
      {
        birth: { readBirth: unexpected },
        decodeResource: unexpected,
        artifacts: { put: unexpected, get: unexpected },
        events: new JournalRangeReader(
          { readPartitionRows: unexpected, readStreamRows: unexpected },
          JOURNAL_EVENT_REGISTRY,
        ),
        snapshots: {
          record: unexpected,
          list: unexpected,
          readCognition: unexpected,
          readCommitted: async () => ({
            scope: { ...state, spaceId },
            streamId: "scene" as StreamId,
            coveredPartitionSequence: 1n,
            coveredStreamSequence: 1n,
            continuationOpen: false,
            packContentHash: "pack",
            stored: encodePartitionState({ state: earlier, randomState: "[1,[]]", schedules: [] }),
          }),
        },
        perceptionBaseline: async () => ({
          ...baseline,
          parentTimelineId: "parent",
          replay: unexpected,
          historyAtCut: unexpected,
          perceptionSequence: 0n,
          drafts: [],
          sources: async () => physicalSources(page),
        }),
      } as never,
    );
  }
  const witness = await rebuild("witness");
  expect(witness.drafts).toMatchObject([
    {
      type: "PerceptionRecorded",
      actorId: "witness",
      simulationTime: 100n,
      payload: {
        sourceEventId,
        sourceEventType: "visitor.media",
        modality: "sound",
        detailLevel: "full",
      },
    },
    { type: "EpisodeRecorded", actorId: "witness" },
  ]);
  expect(live.map((entry) => entry.draft)).toEqual(witness.drafts);
  expect((await rebuild("away")).drafts).toEqual([]);
});

it("names a required player in a refusal only as the visitor's senses show it", async () => {
  const withPlayer = (discoverBy?: "listen") => ({
    ...map,
    entities: [
      { ...map.entities[0]!, media: { kind: "recording" as const, transcript, playerId: "deck" } },
      { id: "deck", name: "Tape deck", description: "A deck", ...(discoverBy && { discoverBy }) },
    ],
  });
  expect((await play("Tape", withPlayer())).append.stableResult).toMatchObject({
    refusal: { code: "no-player", reason: "You need a working Tape deck within reach." },
  });
  expect((await play("Tape", withPlayer("listen"))).append.stableResult).toMatchObject({
    refusal: { code: "no-player", reason: "You need a working player within reach." },
  });
});

it("takes a deleted thing out with the assets and relationships bound to it, live and replayed", () => {
  const bound = createWorldState({
    ...state,
    assetBindings: ["tape", "witness"].map((subjectId) => ({
      bindingId: `look.${subjectId}`,
      assetId: "fixture.asset",
      subjectId,
      slot: "look",
    })),
    structuralRelationships: [
      { id: "beside", kind: "beside", fromId: "witness", toId: "away" },
      { id: "watches", kind: "watches", fromId: "witness", toId: "tape" },
    ],
  } as never);
  const brought = [{ objectId: "tape", personaId: "ada", mediaId: "item", mediaKind: "sound" }];
  const withdrawn = withdrawThing(bound, brought as never, "tape" as never, {
    by: "bringer",
    held: false,
  });
  if (!withdrawn.ok) throw new Error(withdrawn.reason);
  expect(withdrawn.next.assetBindings?.map(({ subjectId }) => subjectId)).toEqual(["witness"]);
  expect(withdrawn.next.structuralRelationships?.map(({ id }) => id)).toEqual(["beside"]);
  expect(replayWithdrawn(bound, withdrawn.payload)).toEqual(withdrawn.next);
  expect(shownWithout(bound, new Set(["tape"])).assetBindings).toHaveLength(1);
});
