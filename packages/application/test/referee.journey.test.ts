// test-tier: 0
// test-seconds: 0.1
// test-claim: Binds referee receipts to local actions, separates private evidence and replays
//   recorded marks. Rechecks marks and finds after another visitor acts.

import type {
  CommandId,
  EventId,
  ObjectId,
  PrincipalId,
  SpaceId,
  StreamId,
  WorldMembershipId,
  WorldPersonaId,
} from "@clockgrove/contracts";
import { createWorldState } from "@clockgrove/domain";
import {
  decideVisitorSense,
  emptyVisitorSenses,
  replayVisitorSense,
  type VisitorMap,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  decodePartitionState,
  encodePartitionState,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  physicalSources,
  prepareVisitorReferee,
  publicVisitorRefereePayload,
  rebuildActorCognition,
  replayPartition,
  replayRecordedReferee,
  settleVisitorReferee,
  settleVisitorSenses,
  VISITOR_REFEREE,
  type WorldCommandAppend,
} from "../src/index.js";

import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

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

it("checks a words-only selection against both the offered pairs and current perception", () => {
  const prepared = prepareVisitorReferee(context, call);
  if (!prepared.ok) throw new Error(prepared.reason);
  const proposal = { kind: "mark", grade: 1, toolId: "hammer", targetId: "desk" };
  expect(prepared.request.offers).toEqual([proposal, { ...proposal, grade: 2 }]);
  const answer = { ...reply, value: { proposal } };
  const settled = settleVisitorReferee(context, prepared, answer, eventId);
  expect(settled.evidence.pair).toEqual(pair);
  expect(settled.effect.transition).toEqual({
    ...pair,
    spaceId,
    condition: { mark: 1, damageEventId: "decision" },
  });
  const dark = {
    ...context,
    policy: { ...policy, spaces: policy.spaces.map((space) => ({ ...space, dark: true })) },
  };
  const invalid = { ...reply, value: { proposal: { ...proposal, targetId: "witness" } } };
  for (const refusal of [
    settleVisitorReferee(context, prepared, invalid, eventId),
    settleVisitorReferee(dark, prepared, answer, eventId),
  ]) {
    expect(refusal).toMatchObject({ state, takesNoTime: true });
    expect(refusal.outcome).toMatchObject({
      changed: false,
      code: "not-offered",
      reason: "That change was not offered to the referee.",
    });
  }
});

it("settles marks and finds after another visitor acts and names what prevents them", () => {
  const room: VisitorMap = {
    ...policy,
    entities: [
      ...policy.entities,
      { id: "witness", name: "Bell", description: "Brass", discoverBy: "touch" },
    ],
    stateConditions: [
      {
        entityId: "witness",
        state: "found",
        dark: false,
        actions: ["referee"],
        reason: "You need light.",
      },
    ],
  };
  const here = { ...context, policy: room };
  const prepared = prepareVisitorReferee(here, call);
  if (!prepared.ok) throw new Error(prepared.reason);
  const mark = { ...reply, value: { proposal: { kind: "mark", grade: 1, ...pair } } };
  const find = { ...reply, value: { proposal: { kind: "found", thing: "hidden-3" } } };

  const bob = {
    ...here,
    visitor: {
      ...visitor,
      principalId: "friend" as PrincipalId,
      personaId: "bob" as WorldPersonaId,
    },
  };
  const other = prepareVisitorReferee(bob, call, pair);
  if (!other.ok) throw new Error(other.reason);
  const blow = settleVisitorReferee(
    bob,
    other,
    {
      ...reply,
      record: {
        ...record,
        attribution: { ...record.attribution, principalId: "friend", personaId: "bob" },
      },
    },
    "friend-mark" as EventId,
  );
  expect(blow.state.revision).toBe(8n);
  const after = { ...here, current: { ...here.current, state: blow.state } };
  expect(settleVisitorReferee(after, prepared, find, eventId)).toMatchObject({
    discovery: { kind: "discovered", personaId: "ada", objectId: "witness" },
    effect: { transition: null, revision: "8" },
  });
  expect(settleVisitorReferee(after, prepared, mark, eventId)).toMatchObject({
    takesNoTime: true,
    outcome: {
      changed: false,
      code: "no-effect",
      reason: "The existing mark is at least that strong.",
    },
  });

  const later = createWorldState({ ...state, revision: 8n, weather: { rainIntensity: 1 } });
  const rainy = { ...here, current: { ...here.current, state: later } };
  expect(settleVisitorReferee(rainy, prepared, mark, eventId)).toMatchObject({
    state: { revision: 9n, weather: { rainIntensity: 1 } },
    effect: { transition: { ...pair, condition: { mark: 1, damageEventId: eventId } } },
  });
  const moved = { ...rainy, visitor: { ...visitor, spaceId: "hall" as SpaceId } };
  expect(settleVisitorReferee(moved, prepared, find, eventId).outcome).toMatchObject({
    code: "unknown-target",
    reason: "You are no longer in the place where you tried that.",
  });
  const taken = {
    ...rainy,
    current: {
      state: later,
      possessions: [
        {
          objectId: pair.toolId,
          holder: { kind: "persona" as const, personaId: bob.visitor.personaId },
        },
      ],
    },
  };
  expect(settleVisitorReferee(taken, prepared, mark, eventId).outcome).toMatchObject({
    changed: false,
    code: "unknown-target",
    reason: "Try listening or feeling around here.",
  });
  const plain = prepareVisitorReferee(context, call);
  if (!plain.ok) throw new Error(plain.reason);
  expect(settleVisitorReferee({ ...taken, policy }, plain, mark, eventId)).toMatchObject({
    state: later,
    evidence: { interpreted: mark.value.proposal },
    takesNoTime: true,
    outcome: {
      changed: false,
      code: "tool-unreachable",
      reason: "You need to carry the tool or have it within reach.",
    },
  });
});

it("offers the public handles found by touch in darkness only to their discoverer", () => {
  const dark: VisitorMap = {
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: true })),
    entities: policy.entities.map((item) => ({ ...item, discoverBy: "touch" })),
  };
  const touch = decideVisitorSense(dark, context.current, visitor, { kind: "touch" });
  if (!touch.ok) throw new Error(touch.reason);
  const senses = touch.facts.reduce(replayVisitorSense, emptyVisitorSenses);
  const known = { ...context, policy: dark, visitor: { ...visitor, senses } };
  const prepared = prepareVisitorReferee(known, call);
  if (!prepared.ok) throw new Error(prepared.reason);
  const proposal = {
    kind: "mark",
    grade: 1,
    toolId: "visitor-object-0",
    targetId: "visitor-object-1",
  };
  expect(prepared.request.offers).toEqual([proposal, { ...proposal, grade: 2 }]);
  const settled = settleVisitorReferee(known, prepared, { ...reply, value: { proposal } }, eventId);
  expect(settled.evidence.pair).toEqual(pair);
  expect(settled.outcome.changed).toBe(true);
  const other = { ...known.visitor, personaId: "bob" as WorldPersonaId };
  const unseen = prepareVisitorReferee({ ...known, visitor: other }, call);
  if (!unseen.ok) throw new Error(unseen.reason);
  expect(unseen.request.offers).toEqual([]);
});

it("checks the original offer and current light before recording a private discovery", () => {
  const reason = "Only in darkness.";
  const hidden: VisitorMap = {
    ...policy,
    spaces: policy.spaces.map((space) => ({ ...space, dark: true })),
    entities: [
      ...policy.entities,
      { id: "witness", name: "Bell", description: "Brass", discoverBy: "touch" },
    ],
    stateConditions: [
      { entityId: "witness", state: "found", dark: true, actions: ["referee"], reason },
    ],
  };
  const dark = { ...context, policy: hidden };
  const lit = {
    ...dark,
    visitor: { ...visitor, senses: { ...visitor.senses, burning: [pair.toolId] } },
  };
  const offered = prepareVisitorReferee(dark, call, pair);
  const withheld = prepareVisitorReferee(lit, call, pair);
  if (!offered.ok || !withheld.ok) throw new Error("Expected two eligible requests");
  const proposal = { kind: "found", thing: "hidden-3" };
  const answer = { ...reply, value: { proposal } };
  for (const hints of [pair, { toolId: pair.toolId }, { targetId: pair.targetId }]) {
    const limited = prepareVisitorReferee(dark, call, { ...hints, onlyNamed: true });
    if (!limited.ok) throw new Error(limited.reason);
    expect(limited.request.offers).not.toContainEqual(proposal);
    expect(settleVisitorReferee(dark, limited, answer, eventId).outcome).toMatchObject({
      changed: false,
      code: "not-offered",
    });
  }
  expect(offered.request.offers).toContainEqual(proposal);
  expect(withheld.request.offers).not.toContainEqual(proposal);
  const relit = {
    ...lit,
    current: { ...lit.current, state: createWorldState({ ...state, revision: 8n }) },
  };
  expect(settleVisitorReferee(relit, offered, answer, eventId).outcome).toMatchObject({
    changed: false,
    code: "state-condition",
    reason,
  });
  expect(settleVisitorReferee(dark, withheld, answer, eventId).outcome).toMatchObject({
    changed: false,
    code: "not-offered",
  });
  const settled = settleVisitorReferee(dark, offered, answer, eventId);
  if (!("discovery" in settled)) throw new Error(settled.outcome.reason);
  expect(settled.state).toBe(state);
  expect(settled.effect).toEqual({ transition: null, revision: "7", simulationTime: "100" });
  const sensory = settleVisitorSenses({
    ...dark,
    ...visitor,
    worldMembershipId: "member" as WorldMembershipId,
    commandId: "find" as CommandId,
    firstEventIndex: 1,
    listeners: [],
    action: { kind: "referee", discovery: settled.discovery },
  });
  expect(sensory).toMatchObject({
    found: [{ id: "visitor-object-2", name: "Bell" }],
    events: [
      {
        type: "visitor.sense",
        eventId: "find:event:1",
        privacyClass: "operator_evidence",
        payload: { kind: "discovered", personaId: "ada", objectId: "witness" },
      },
    ],
  });
});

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
  expect(decision.evidence).toEqual({
    action: call.action,
    modelStatus: "picked",
    pair,
    receipt: record,
    interpreted: { kind: "mark", grade: 1, toolId: "hammer", targetId: "desk" },
  });
  expect(decision.outcome).toEqual({
    changed: true,
    reason: "The tool left a mark on the target.",
    mark: 1,
    disclosure: { voiceMode: "interpreted", text: "AI decision" },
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
  expect(stale).toMatchObject({ state, takesNoTime: true });
  // An answer that was none is no try, whether or not what it proposed has a code of its own.
  const failed = (rejectedProposal: object) =>
    settleVisitorReferee(
      context,
      { ...prepared, request: { ...prepared.request, conditions: [] } } as never,
      { ...reply, status: "failed", code: "invalid_output", rejectedProposal } as never,
      eventId,
    );
  expect(failed({ kind: "mark", grade: 1, material: "gold" })).toMatchObject({ takesNoTime: true });
  expect(stale.outcome.reason).toBe("The scene changed before the action could take effect.");
  const denied = settleVisitorReferee(
    context,
    prepared,
    { ...reply, value: { proposal: { kind: "mark", grade: 1, material: "gold" } } },
    eventId,
  );
  expect(denied.outcome.reason).toBe("That action has no supported effect here.");
  // The referee ruled on it: a try that failed, which takes its length.
  expect(denied).not.toHaveProperty("takesNoTime");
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
      disclosure: { voiceMode: "interpreted", text: "AI decision" },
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
    events: { readPartition: async () => page, partitionHead: unexpected },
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

it("confirms a lethal blow, cancels the decision and replays death and succession at earned time", async () => {
  const { targetId: objectId } = pair;
  const integratedAt = 0n as typeof state.simulationTime;
  const living = createWorldState({
    ...state,
    entities: state.entities.map((e) =>
      e.objectId === objectId
        ? {
            ...e,
            // The last of a group that acts.
            resource: { kind: "sheep", quantity: 1 },
            lifecycle: { status: "active" },
            needs: {
              hunger: 0,
              wetness: 0,
              hungerRemainder: 0n,
              wetnessRemainder: 0n,
              integratedAt,
            },
          }
        : { ...e, physics: { ...e.physics!, mass: 800 } },
    ),
    wellbeing: {
      entries: [
        {
          objectId,
          thirst: 0,
          thirstRemainder: 0n,
          health: 10000,
          healthRemainder: 0n,
          comfort: "comfortable",
          integratedAt,
        },
      ],
    },
    lifecycle: {
      households: ["family"],
      entries: [
        {
          objectId,
          householdId: "family",
          parentIds: [],
          generation: 0,
          bornAt: 0n,
          stageIndex: 0,
          conceptions: 0,
          lastBirthAt: null,
          gestation: null,
          death: null,
        },
      ],
    },
  });
  const marked = {
    ...policy,
    entities: policy.entities.map((e) => ({
      ...e,
      irreversible: true,
      ...(e.id === objectId && { light: { flame: true, heat: true } }),
    })),
    standingSounds: [
      {
        id: "hum",
        spaceId,
        radius: 1,
        silentWhenBurningIn: [spaceId],
        description: "Humming.",
        stopped: "Silence.",
        returned: "It resumes.",
      },
    ],
  };
  const senses = { ...emptyVisitorSenses, burning: [objectId] };
  const listener = {
    personaId: "ben" as WorldPersonaId,
    principalId: "other" as PrincipalId,
    worldMembershipId: "other-member" as WorldMembershipId,
    spaceId,
  };
  const prepared = prepareVisitorReferee(
    {
      visitor: { ...visitor, senses },
      policy: marked,
      current: { state: living, possessions: [] },
    },
    call,
    pair,
  );
  if (!prepared.ok) throw new Error(prepared.reason);
  const document = {
    state: living,
    randomState: "untouched",
    schedules: [
      {
        id: "decision",
        kind: "world.decision",
        payload: { objectId, schemaVersion: 1 },
        idempotencyKey: "occurrence",
        dueAt: 200n,
        priority: 1,
        tieBreakKey: "desk",
        payloadVersion: 1,
        tenantId: state.tenantId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        ownerPartitionId: state.partitionId,
        catchUpClass: "exact",
      } as never,
    ],
  };
  const accepted = prepared;
  async function act(warningActHash?: string) {
    const request = fixtureRequest(
      {
        ...FIXTURE_SCOPE,
        tenantId: state.tenantId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        partitionId: state.partitionId,
        principalId: visitor.principalId,
        spaceId,
      },
      warningActHash ? "confirm" : "warn",
      [],
    );
    const identity = {
      principalId: visitor.principalId,
      personaId: visitor.personaId,
      worldMembershipId: "member",
    };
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
          type: VISITOR_REFEREE,
          expected: { partitionRevision: living.revision },
          attribution: {
            ...request.command.attribution,
            ...identity,
            effectiveActorId: visitor.personaId,
          },
          payload: {
            schemaVersion: 1,
            ...pair,
            action: call.action,
            ...(warningActHash && { confirmCommandId: "warn" }),
          },
        },
      } as never,
      {
        visitors: { policy: marked, contentHash: "pack" },
        behavior: {
          behaviorFor: async () =>
            ({
              contentHash: "pack",
              policy: {
                version: "1",
                lifecycle: {
                  schemaVersion: 2,
                  kinds: [
                    { archetypes: ["fixture.object@1"], successorRule: "heir", deathHealth: 0 },
                  ],
                },
              },
            }) as never,
        },
        journal: {
          async executeWorldCommand(_, step) {
            append = step({
              document,
              schedules: encodePartitionState(document).schedules,
              coveredHeadSequence: 0n,
              revision: living.revision,
              packContentHash: "pack",
              visitorAnchor: spaceId,
              visitorSenses: senses,
              visitorListeners: [listener],
              holdings: { possessions: [], presentPersonas: [] },
              ...(warningActHash && { warningActHash }),
              refereeDecision: {
                prepared: accepted,
                answer: { ok: true, reply: { ...reply, value: { proposal: { kind: "kill" } } } },
              },
            });
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      },
    );
    return append;
  }
  const warning = await act();
  expect(warning.events).toEqual([]);
  expect(warning.stableResult).toMatchObject({ refusal: { code: "confirmation-required" } });
  const committed = await act(
    (warning.stableResult as { refusal: { actHash: string } }).refusal.actHash,
  );
  expect(committed.events.map((e) => e.type)).toEqual([
    VISITOR_REFEREE,
    "lifecycle.died",
    "lifecycle.successor-intended",
    "visitor.hearing",
  ]);
  expect(committed.events.map((e) => e.eventId)).toEqual([
    "confirm:event:0",
    "confirm:event:1",
    "confirm:event:2",
    "confirm:event:3",
  ]);
  expect(committed.events[3]).toMatchObject({
    privacyClass: "operator_evidence",
    payload: { ...listener, kind: "sound-returned", act: "referee", soundId: "hum" },
  });
  expect(committed.stableResult).toMatchObject({ eventCount: 3 });
  expect(committed.events[1]?.payload).toMatchObject({ lifecycleActorId: objectId });
  expect(committed.dispatches).toMatchObject([
    { channel: "world-reactions", eventId: "confirm:event:0", payload: { eventCount: 3 } },
  ]);
  expect(committed.schedules).toEqual({
    done: [{ scheduleId: "decision", idempotencyKey: "occurrence" }],
    put: [],
  });
  const live = decodePartitionState(committed.state!);
  expect(live.schedules).toEqual([]);
  expect(live.state.lifecycle?.entries[0]?.death).toEqual({ cause: "health", diedAt: 100n });
  const unexpected = (): never => {
    throw new Error("Unexpected replay I/O");
  };
  const replayed = await replayPartition(
    living,
    {
      state: createWorldState({ ...living, simulationTime: integratedAt }),
      coveredPartitionSequence: 0n,
    },
    4n,
    {
      birth: { readBirth: unexpected },
      decodeResource: unexpected,
      events: {
        readPartition: async () =>
          committed.events.map((event, index) => ({
            ...event,
            partitionSequence: BigInt(index + 1),
          })),
        partitionHead: unexpected,
      },
    },
  );
  expect(replayed.state).toEqual(live.state);
  const last = replayed.state.entities.find((entity) => entity.objectId === objectId);
  expect(last?.resource).toEqual({ kind: "sheep", quantity: 0 });
});
