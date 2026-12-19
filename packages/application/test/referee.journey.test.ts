import type {
  CommandId,
  EventId,
  ObjectId,
  PrincipalId,
  SpaceId,
  StreamId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import { emptyVisitorSenses, type VisitorMap } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  encodePartitionState,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  physicalSources,
  prepareVisitorReferee,
  publicVisitorRefereePayload,
  rebuildActorCognition,
  replayPartition,
  replayRecordedReferee,
  settleVisitorReferee,
  VISITOR_REFEREE,
} from "../src/index.js";

const spaceId = "room" as SpaceId;
const visitor = {
  personaId: "ada" as WorldPersonaId,
  principalId: "player" as PrincipalId,
  spaceId,
  senses: emptyVisitorSenses,
};
const policy: VisitorMap = {
  entrySpaceId: spaceId,
  spaces: [{ id: spaceId, name: "Room", description: "A room", exits: [] }],
  entities: [
    { id: "hammer", name: "Hammer", description: "Heavy", toolUses: ["strike"] },
    {
      id: "desk",
      name: "Desk",
      description: "Oak",
      targetUses: ["strike"],
      visitorUses: ["strike"],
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
  entities: ["hammer", "desk", "witness"].map((objectId) => ({
    objectId,
    spaceId,
    archetypeId: "fixture.object@1",
    pose: { frameId: "floor", frameVersion: 1, coordinates: [0n, 0n] },
    physics: { mass: 500, material: "oak", shape: "box", movable: true, breakable: false },
  })),
} as never);
const context = { visitor, policy, current: { state, possessions: [] } };
const pair = { toolId: "hammer" as ObjectId, targetId: "desk" as ObjectId };
const call = { alias: "judge", callId: "request", action: "Scratch the desk with the hammer" };
const record = {
  alias: "judge",
  callId: "request",
  decision: "primary",
  costMicrousd: 6,
  attempts: [{ model: "judge-v1", inputTokens: 9, outputTokens: 3, costMicrousd: 6 }],
  attribution: {
    tenantId: "tenant",
    worldId: "world",
    personaId: "ada",
    principalId: "player",
    actorId: null,
    audience: { kind: "space", id: "room" },
  },
};
const reply = {
  status: "completed",
  record,
  value: { proposal: { kind: "mark", grade: 1 } },
} as const;
const eventId = "decision" as EventId;

it("separates a local AI decision from its private receipt and replays only the recorded mark", () => {
  const prepared = prepareVisitorReferee(context, call, pair);
  if (!prepared.ok) throw new Error(prepared.reason);
  expect(prepared.request).toEqual({
    ...call,
    tenantId: "tenant",
    worldId: "world",
    principalId: "player",
    personaId: "ada",
    spaceId: "room",
    tool: "Hammer: Heavy",
    target: "Desk: Oak",
  });
  const decision = settleVisitorReferee(context, prepared, reply, eventId);
  expect(decision.evidence).toEqual({ action: call.action, pair, receipt: record });
  expect(decision.outcome).toEqual({
    changed: true,
    reason: "The tool left a mark on the target.",
    mark: 1,
    disclosure: { voiceMode: "interpreted", text: "AI referee decision" },
  });
  expect(decision.effect).toEqual({
    revision: "8",
    simulationTime: "100",
    transition: { ...pair, spaceId: "room", condition: { mark: 1, damageEventId: "decision" } },
  });
  expect(
    decision.state.entities.find(({ objectId }) => objectId === pair.targetId)?.useCondition,
  ).toEqual({ mark: 1, damageEventId: "decision" });
  expect(replayRecordedReferee(state, JSON.parse(JSON.stringify(decision.effect)))).toEqual(
    decision.state,
  );
  expect(() => replayRecordedReferee(decision.state, decision.effect)).toThrow();
});

it("refuses inaccessible operands, mismatched receipts and stale or unsupported effects", () => {
  expect(prepareVisitorReferee(context, call, { ...pair, targetId: pair.toolId })).toEqual({
    ok: false,
    code: "same-object",
    reason: "Choose a different target.",
  });
  const prepared = prepareVisitorReferee(context, call, pair);
  if (!prepared.ok) throw new Error(prepared.reason);
  expect(() =>
    settleVisitorReferee(
      context,
      prepared,
      { ...reply, record: { ...record, callId: "other" } },
      eventId,
    ),
  ).toThrow("receipt does not match");
  const stale = settleVisitorReferee(
    { ...context, visitor: { ...visitor, spaceId: null } },
    prepared,
    reply,
    eventId,
  );
  expect(stale.state).toBe(state);
  expect(stale.outcome.reason).toBe("The scene changed before the action could take effect.");
  const denied = settleVisitorReferee(
    context,
    prepared,
    { ...reply, value: { proposal: { kind: "mark", grade: 1, material: "gold" } } },
    eventId,
  );
  expect(denied.outcome.reason).toBe("That action has no supported effect here.");
  expect(denied.effect).toEqual({ transition: null, revision: "7", simulationTime: "100" });
  expect(replayRecordedReferee(state, denied.effect)).toBe(state);
  const earlier = createWorldState({
    ...state,
    simulationTime: 50n as typeof state.simulationTime,
  });
  expect(replayRecordedReferee(earlier, denied.effect)).toEqual(denied.state);
});

it("recovers a silent refusal and a single audible mark from the public journal", async () => {
  expect(JOURNAL_EVENT_REGISTRY.entries).toContainEqual({
    type: "visitor.referee",
    schemaVersion: 2,
  });
  const prepared = prepareVisitorReferee(context, call, pair);
  if (!prepared.ok) throw new Error(prepared.reason);
  const page = [null, reply.value.proposal].map((proposal, index) => {
    const id = index === 0 ? ("refusal" as EventId) : eventId;
    const decision = settleVisitorReferee(context, prepared, { ...reply, value: { proposal } }, id);
    return {
      partitionSequence: BigInt(index + 1),
      eventId: id,
      commandId: `command-${id}` as CommandId,
      privacyClass: "public_scene",
      type: VISITOR_REFEREE,
      payload: publicVisitorRefereePayload(decision),
    };
  });
  expect(JSON.parse(JSON.stringify(page[1]?.payload))).toEqual({
    effect: {
      revision: "8",
      simulationTime: "100",
      transition: {
        targetId: "desk",
        spaceId: "room",
        condition: { mark: 1, damageEventId: "decision" },
      },
    },
    outcome: {
      changed: true,
      reason: "The tool left a mark on the target.",
      mark: 1,
      disclosure: { voiceMode: "interpreted", text: "AI referee decision" },
    },
  });
  const start = {
    state: createWorldState({ ...state, simulationTime: 50n as typeof state.simulationTime }),
    coveredPartitionSequence: 0n,
  };
  function unexpected(): never {
    throw new Error("Unexpected I/O during replay from a fork baseline");
  }
  const recovery = {
    birth: { readBirth: unexpected },
    decodeResource: unexpected,
  };
  const replayed = await replayPartition(state, start, 2n, {
    ...recovery,
    events: { readPartition: async () => page },
  });
  expect(replayed.state.revision).toBe(8n);
  expect(replayed.state.entities.find(({ objectId }) => objectId === "desk")?.useCondition).toEqual(
    { mark: 1, damageEventId: "decision" },
  );
  expect(
    physicalSources(page.map((entry) => ({ ...entry, privacyClass: "conversation" }))),
  ).toEqual([]);
  const rebuilt = await rebuildActorCognition(
    {
      tenantId: state.tenantId,
      principalId: visitor.principalId,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    },
    state,
    {
      policyVersion: "senses@1",
      actors: ["witness"],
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
    },
    "witness",
    2n,
    {
      ...recovery,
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
          coveredPartitionSequence: 2n,
          coveredStreamSequence: 2n,
          continuationOpen: false,
          packContentHash: "pack",
          stored: encodePartitionState({
            state: replayed.state,
            randomState: '[1,["array",[]]]',
            schedules: [],
          }),
        }),
      },
      perceptionBaseline: async () => ({
        ...start,
        parentTimelineId: "parent",
        replay: unexpected,
        historyAtCut: unexpected,
        perceptionSequence: 0n,
        drafts: [],
        sources: async () => physicalSources(page),
      }),
    },
  );
  expect(rebuilt.drafts).toMatchObject([
    {
      type: "PerceptionRecorded",
      simulationTime: 100n,
      payload: {
        sourceEventId: "decision",
        sourceEventType: "visitor.use",
        modality: "sound",
      },
    },
    { type: "EpisodeRecorded" },
  ]);
});
