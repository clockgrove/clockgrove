// test-tier: 0
// test-seconds: 0
// test-claim: A whisper's recipient hears its words only when the installed perception policy lets
//   it hear in full, live and on replay

import type { PrincipalId, SpaceId, StreamId, WorldPersonaId } from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { emptyVisitorSenses } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  encodePartitionState,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  physicalSources,
  rebuildActorCognition,
  type WorldCommandAppend,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const spaceId = "room" as SpaceId;
const visitor = { personaId: "ada" as WorldPersonaId, principalId: "player" as PrincipalId };
const text = "Only you know the code.";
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
  entities: ["keeper", "pilot"].map((objectId, index) => ({
    objectId,
    spaceId,
    archetypeId: "fixture.object@1",
    conversationMode: "cognitive",
    pose: { frameId: "floor", frameVersion: 1, coordinates: [BigInt(index), 0n] },
    physics: { mass: 500, material: "oak", shape: "box", movable: true, breakable: false },
  })),
} as never);
const policy = (overrides: object = {}) =>
  ({
    policyVersion: "senses@1",
    actors: ["keeper", "pilot"],
    modality: "sight",
    modalities: {},
    policy: {
      version: 3,
      modalities: [
        { modality: "sight", range: 1000 },
        { modality: "sound", range: 1000 },
      ],
      viewers: [],
      subscribers: [],
      attention: [],
      occlusions: [],
      access: [],
      ...overrides,
    },
  }) as unknown as WorldPerceptionPolicy;
function unexpected(): never {
  throw new Error("Unexpected I/O or model call");
}

/** Submits `visitor.whisper` to the pilot under `perception`, then rebuilds each character from the journal. */
async function whisper(perception: WorldPerceptionPolicy) {
  const request = fixtureRequest({ ...FIXTURE_SCOPE, ...visitor, spaceId } as never, "hush", []);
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
        type: "visitor.whisper",
        attribution: { ...request.command.attribution, ...identity, effectiveActorId: "ada" },
        payload: { schemaVersion: 1, text, recipient: { kind: "character", characterId: "pilot" } },
      },
    } as never,
    {
      visitors: {
        policy: { entrySpaceId: spaceId, spaces: [{ id: spaceId, exits: [] }], entities: [] },
        contentHash: "pack",
      },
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
  const page = append.events.map((event) => ({
    ...event,
    commandId: request.command.commandId,
    partitionSequence: 1n,
  }));
  const live = (append.perceptions?.perceptions ?? []).map((entry) => entry.draft);
  const rebuild = async (actorId: string) =>
    (
      await rebuildActorCognition(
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
              stored: encodePartitionState({ state, randomState: "[1,[]]", schedules: [] }),
            }),
          },
          perceptionBaseline: async () => ({
            state,
            coveredPartitionSequence: 0n,
            parentTimelineId: "parent",
            replay: unexpected,
            historyAtCut: unexpected,
            perceptionSequence: 0n,
            drafts: [],
            sources: async () => physicalSources(page),
          }),
        } as never,
      )
    ).drafts;
  const perceived: Record<string, unknown> = {};
  for (const actorId of ["keeper", "pilot"]) {
    const rebuilt = await rebuild(actorId);
    // Replay of the recorded whisper perceives exactly what the live command did.
    expect(rebuilt).toEqual(live.filter((draft) => draft.actorId === actorId));
    const recorded = rebuilt.find((draft) => draft.type === "PerceptionRecorded");
    perceived[actorId] = recorded && (recorded.payload as { modality: string }).modality;
  }
  const { payload } = append.events[0] as { payload: Record<string, unknown> };
  return { unheard: payload.recipientUnheard ?? false, witnesses: payload.witnesses, perceived };
}

it("a whisper's recipient hears it only when the installed policy lets it hear in full, live and on replay", async () => {
  // Heard: the pilot perceives the words by ear; the keeper sees the whisper happen.
  expect(await whisper(policy())).toEqual({
    unheard: false,
    witnesses: ["keeper"],
    perceived: { keeper: "sight", pilot: "sound" },
  });
  // Deafened, the recipient is recorded unheard and only sees the whisper, as an onlooker: no words.
  expect(
    await whisper(policy({ occlusions: [{ observerId: "pilot", modality: "sound" }] })),
  ).toEqual({
    unheard: true,
    witnesses: ["keeper", "pilot"],
    perceived: { keeper: "sight", pilot: "sight" },
  });
  // Reduced or denied, it perceives the whisper not at all.
  for (const effect of ["reduce", "deny"])
    expect(await whisper(policy({ access: [{ observerId: "pilot", effect }] }))).toEqual({
      unheard: true,
      witnesses: ["keeper"],
      perceived: { keeper: "sight", pilot: undefined },
    });
});
