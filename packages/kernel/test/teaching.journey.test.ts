// test-tier: 0
// test-seconds: 0.1
// test-claim: Ordinary command validation and directed trust govern a private Tell belief and any
//   later transmission

import {
  decodeEpisodeRecorded,
  type ObjectId,
  type SimTimeMs,
  type SpaceId,
} from "@clockgrove/contracts";
import {
  createWorldState,
  DomainValidationError,
  decodeWorldScenario,
  personalitySchema,
  replayWorldEvents,
  type WorldEvent,
} from "@clockgrove/domain";
import { describe, expect, it, vi } from "vitest";
import * as promiseValidation from "../../domain/src/promises.js";
import {
  createWorldSchedules,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_BELIEF_POLICY_RESOURCE,
  DEFAULT_RELATIONSHIP_POLICY,
  decodeBeliefPolicy,
  executeTeachingChoice,
  executeWorldKernel,
  foldWorldCognition,
  type PerceptionSourceEvent,
  reviseRelationship,
  type TeachingCandidate,
  type TeachingChoiceInput,
  type TeachPayload,
  type TellPayload,
  type WorldKernelInput,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { food, shelter, utilitySample, utilityWorld, WITH } from "./decisions.scenario.js";
import { movementInput, mover, spatialFixture, startPayload, toPose } from "./spatial.scenario.js";

const speaker = "elder";
const learner = "young";
const peer = "peer";
const claim: TellPayload & Pick<TeachPayload, "relation"> = {
  schemaVersion: 1,
  recipientId: learner,
  subjectId: "porch",
  relation: "shelters",
};
const actor = {
  integratedAt: 0n as SimTimeMs,
  meters: [
    { name: "hunger", value: 0, remainder: 0n, perInterval: 0 },
    { name: "wetness", value: 0, remainder: 0n, perInterval: 0 },
  ],
};
const perception: WorldPerceptionPolicy = {
  policyVersion: "test.perception@1",
  actors: [speaker, learner, peer],
  modality: "social",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "social", range: 2000 }],
    access: [],
    attention: [],
    occlusions: [],
    subscribers: [],
    viewers: [],
  },
};

async function fixture(
  near = true,
  holder: { x?: bigint; spaceId?: SpaceId; seeker?: boolean } = {},
) {
  const input = await spatialFixture([
    mover(speaker, [0n, 0n], { actor }),
    mover(learner, [0n, 0n], { actor, ...(near ? {} : { spaceId: "elsewhere" as SpaceId }) }),
    mover(peer, [0n, 0n], {
      actor,
      ...(holder.seeker
        ? { selectedAction: { kind: "seek-food" as const, targetObjectId: "dish" as ObjectId } }
        : {}),
    }),
    mover("porch", [4000n, 0n]),
    mover("dish", [holder.x ?? 0n, 0n], {
      ...(holder.spaceId ? { spaceId: holder.spaceId } : {}),
      resource: { kind: "food", quantity: 2 },
    }),
  ]);
  return {
    ...input,
    schedules: createWorldSchedules(input.partition.state, input.pack.pack, input.ids),
  };
}

function act(base: WorldKernelInput, type: string, payload: unknown, id: string, actor = speaker) {
  if (base.input.kind !== "command") throw new Error("command fixture required");
  const command = {
    ...base.input.command,
    attribution: { ...base.input.command.attribution, effectiveActorId: actor },
  };
  const attributed = {
    ...base,
    attribution: { ...base.attribution, effectiveActorId: actor },
    input: { kind: "command" as const, command },
  };
  return executeWorldKernel(movementInput(attributed, type, payload, id), { mode: "test" });
}
function told(base: WorldKernelInput, id: string, actor = speaker, payload = claim) {
  return act(base, "social.tell", payload, id, actor);
}

function sources(result: ReturnType<typeof told>, commandId: string): PerceptionSourceEvent[] {
  if (!result.ok) throw new Error(`Command refused: ${JSON.stringify(result.error)}`);
  return result.result.events.map((kernelEvent) => ({
    kernelEvent,
    eventId: kernelEvent.eventId,
    commandId,
  }));
}

const scopeOf = ({ partition: { state } }: WorldKernelInput) => ({
  worldId: state.worldId,
  timelineId: state.timelineId,
});

function demonstrate(
  base: WorldKernelInput,
  objectId = "dish",
  recipientId = learner,
  id = "demonstrate-meal",
) {
  return act(
    base,
    "social.demonstrate",
    { schemaVersion: 1, recipientId, objectId, kind: "food" },
    id,
  );
}

describe("Lead through ordinary planned routes", () => {
  it("offers a route, records a reasoned refusal and stationary wait, then follows by choice", async () => {
    const { template } = await utilityWorld(
      WITH({
        actors: [
          [speaker, null],
          [learner, null],
          [peer, null],
        ],
        items: [shelter("porch", [4000, 0])],
      }),
    );
    const state = {
      ...template.partition.state,
      entities: template.partition.state.entities.map((entity) =>
        entity.objectId === speaker || entity.objectId === learner
          ? {
              ...entity,
              selectedAction: {
                kind: "seek-shelter" as const,
                targetObjectId: "porch" as ObjectId,
              },
            }
          : entity,
      ),
    };
    const base = { ...template, partition: { ...template.partition, state } };
    const waiting = act(base, "social.wait", { schemaVersion: 1 }, "wait", learner);
    expect(sources(waiting, "wait").map((e) => e.kernelEvent)).toMatchObject([
      { type: "social.waited", payload: {}, attribution: { effectiveActorId: learner } },
    ]);
    const invited = act(
      base,
      "social.invite",
      { schemaVersion: 1, recipientId: learner, destinationId: "porch" },
      "invite",
    );
    const events = sources(invited, "invite");
    expect(events[0]?.kernelEvent).toMatchObject({
      type: "social.lead-offered",
      payload: { invitationId: "invite", recipientId: learner },
    });
    const folded = foldWorldCognition(state, events, perception, {
      scope: scopeOf(base),
      policy: DEFAULT_BELIEF_POLICY,
      history: [],
    });
    expect(
      folded.perceptions.find(
        ({ draft }) => draft.type === "PerceptionRecorded" && draft.actorId === learner,
      )?.draft.payload,
    ).toMatchObject({ detailLevel: "full" });
    const after = {
      ...base,
      partition: { ...base.partition, state: folded.state, revision: folded.state.revision },
      witnessedLead: {
        guideId: speaker,
        recipientId: learner,
        invitationId: "invite",
        movementId: "movement-invite",
      },
    };
    const response = {
      schemaVersion: 1,
      guideId: speaker,
      invitationId: "invite",
      reason: "I will wait here.",
    };
    expect(act(base, "social.refuse", response, "unwitnessed", learner)).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: "payload.invitationId" },
    });
    expect(act(after, "social.refuse", response, "other-recipient", peer)).toMatchObject({
      ok: false,
      error: { path: "payload.invitationId" },
    });
    expect(
      act(after, "social.refuse", { ...response, reason: " " }, "empty-reason", learner),
    ).toMatchObject({ ok: false, error: { path: "payload.reason" } });
    expect(
      act(after, "social.refuse", { ...response, reason: "No\u0000thanks" }, "nul-reason", learner),
    ).toMatchObject({ ok: false, error: { code: "invalid-input", path: "payload.reason" } });
    const refused = act(after, "social.refuse", response, "refuse", learner);
    expect(sources(refused, "refuse").map((e) => e.kernelEvent)).toMatchObject([
      {
        type: "social.refused",
        payload: { guideId: speaker, invitationId: "invite", reason: "I will wait here." },
        attribution: { effectiveActorId: learner },
      },
    ]);
    expect(act(after, "social.wait", { schemaVersion: 1 }, "moving-wait")).toMatchObject({
      ok: false,
      error: { path: "actor.movement" },
    });
    const followed = act(
      after,
      "social.follow",
      { schemaVersion: 1, guideId: speaker, invitationId: "invite" },
      "follow",
      learner,
    );
    expect(sources(followed, "follow").map((e) => e.kernelEvent.type)).toEqual([
      "social.lead-followed",
      "movement.started",
    ]);
  });

  it("leads through ordinary planned routes only after the intended recipient chooses a witnessed invitation", async () => {
    const { template: original } = await utilityWorld(
      WITH({
        actors: [
          [speaker, null],
          [learner, null],
          [peer, null],
        ],
        items: [shelter("porch", [4000, 0])],
      }),
    );
    // Both actors have separately chosen this existing legal seek. A different
    // destination must still obey the same utility invariant as movement.start.
    const state = {
      ...original.partition.state,
      entities: original.partition.state.entities.map((entity) =>
        entity.objectId === speaker || entity.objectId === learner
          ? {
              ...entity,
              selectedAction: {
                kind: "seek-shelter" as const,
                targetObjectId: "porch" as ObjectId,
              },
            }
          : entity,
      ),
    };
    const base = { ...original, partition: { ...original.partition, state } };
    const offer = { schemaVersion: 1, recipientId: learner, destinationId: "porch" };
    const unselected = act(original, "social.lead", offer, "no-authorized-seek");
    expect(unselected).toMatchObject({
      ok: false,
      error: { check: "utility.plan-matches-action@1" },
    });
    const proposed = act(base, "social.lead", offer, "lead-one");
    const events = sources(proposed, "lead-one");
    expect(events[0]?.kernelEvent).toMatchObject({
      type: "social.lead-offered",
      payload: { recipientId: learner, invitationId: "lead-one", movementId: "movement-lead-one" },
    });
    const folded = foldWorldCognition(base.partition.state, events, perception, {
      scope: scopeOf(base),
      policy: DEFAULT_BELIEF_POLICY,
      history: [],
    });
    const guideWalk = folded.state.entities.find((e) => e.objectId === speaker)?.movement;
    expect(guideWalk).toMatchObject({ status: "active", movementId: "movement-lead-one" });
    expect(folded.state.entities.find((e) => e.objectId === learner)?.movement).toBeUndefined();
    const full = folded.perceptions.find(
      ({ draft }) =>
        draft.actorId === learner &&
        draft.type === "PerceptionRecorded" &&
        draft.payload.sourceEventType === "social.lead-offered",
    );
    expect(full?.draft.payload).toMatchObject({
      detailLevel: "full",
      perceived: { actorId: speaker, targetId: learner },
    });
    const after = {
      ...base,
      partition: { ...base.partition, state: folded.state, revision: folded.state.revision },
    };
    const witnessedLead = {
      recipientId: learner,
      guideId: speaker,
      invitationId: "lead-one",
      movementId: "movement-lead-one",
    };
    const follow = { schemaVersion: 1, guideId: speaker, invitationId: "lead-one" };
    expect(act(after, "social.lead", follow, "no-witness", learner)).toMatchObject({
      ok: false,
      error: { path: "payload.invitationId" },
    });
    expect(
      act({ ...after, witnessedLead }, "social.lead", follow, "wrong-actor", peer),
    ).toMatchObject({ ok: false, error: { path: "payload.invitationId" } });
    expect(
      act(
        { ...after, witnessedLead },
        "social.lead",
        { ...follow, invitationId: "other" },
        "stale",
        learner,
      ),
    ).toMatchObject({ ok: false, error: { path: "payload.invitationId" } });
    const accepted = act({ ...after, witnessedLead }, "social.lead", follow, "follow-one", learner);
    const following = sources(accepted, "follow-one").map((e) => e.kernelEvent);
    expect(following[0]).toMatchObject({
      type: "social.lead-followed",
      attribution: { effectiveActorId: learner },
      payload: { guideId: speaker, invitationId: "lead-one", movementId: "movement-follow-one" },
    });
    const planned = following.find((e) => e.type === "movement.started");
    const ordinary = sources(
      act(
        after,
        "movement.start",
        {
          schemaVersion: 1,
          objectId: learner,
          destination: guideWalk!.destination,
          unitsPerSecond: guideWalk!.segment.speed.unitsPerSecond,
          observeUntil: state.simulationTime,
        },
        "follow-one",
        learner,
      ),
      "follow-one",
    ).find((e) => e.kernelEvent.type === "movement.started");
    // Exact segment, waypoints, speed, route, crossing state and normal movement ID.
    expect(planned?.payload).toEqual(ordinary?.kernelEvent.payload);
    expect(planned?.type === "movement.started" && planned.payload.movement.status).toBe("active");

    expect(planned).toMatchObject({
      payload: { objectId: learner, movement: { destination: guideWalk?.destination } },
    });
    expect(
      act(base, "social.lead", { ...offer, recipientId: "absent" }, "no-recipient"),
    ).toMatchObject({ ok: false, error: { path: "payload.recipientId" } });
    expect(
      act(base, "social.lead", { ...offer, destinationId: "absent" }, "no-route"),
    ).toMatchObject({ ok: false, error: { path: "payload.destinationId" } });
  });
});

describe("Demonstrate through ordinary physical consumption", () => {
  it("links the witnessed meal to firsthand evidence for its intended observer", async () => {
    const base = await fixture();
    const result = demonstrate(base);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const physical = result.result.events.find((e) => e.type === "resource.consumed");
    expect(physical?.payload).toMatchObject({
      objectId: "dish",
      consumerId: speaker,
      kind: "food",
      quantity: 1,
    });
    expect(result.result.events.at(-1)).toMatchObject({
      type: "social.demonstrated",
      payload: { recipientId: learner, consumptionKernelEventId: physical?.eventId },
    });
    const folded = foldWorldCognition(
      base.partition.state,
      sources(result, "demonstrate-meal"),
      perception,
      { scope: scopeOf(base), policy: DEFAULT_BELIEF_POLICY, history: [] },
    );
    const episodes = folded.perceptions
      .filter(({ draft }) => draft.type === "EpisodeRecorded")
      .map(({ draft }) => ({
        owner: draft.actorId,
        episode: decodeEpisodeRecorded(draft.payload),
      }));
    const lesson = episodes.find(
      ({ owner, episode }) =>
        owner === learner && episode.sourceEventType === "social.demonstrated",
    );
    expect(lesson?.episode).toMatchObject({
      label: "direct",
      sourceEventId: result.result.events.at(-1)?.eventId,
      participants: expect.arrayContaining(["dish", speaker]),
    });
    expect(
      folded.revisions
        .filter((r) => r.payload.provenance.ownerActorId === learner)
        .map((r) => r.payload),
    ).toMatchObject([
      {
        proposition: { subject: "dish", relation: "relieves-hunger", object: learner },
        confidence: 7500,
        provenance: { acquisition: "direct-perception", epistemic: "direct" },
        episodeId: lesson?.episode.episodeId,
      },
    ]);
    expect(folded.revisions.some((r) => r.payload.provenance.ownerActorId === peer)).toBe(false);
    expect(folded.state.entities.find((e) => e.objectId === "dish")?.resource?.quantity).toBe(1);
  });
  it("carries last-unit rescheduling and weakens the witness's existing belief", async () => {
    const base = await fixture(true, { seeker: true });
    const first = demonstrate(base);
    if (!first.ok) throw new Error(JSON.stringify(first.error));
    const fold = (
      before: WorldKernelInput,
      result: typeof first,
      history: Parameters<typeof foldWorldCognition>[3],
    ) =>
      foldWorldCognition(
        before.partition.state,
        sources(result, result.result.events[0]!.commandId),
        perception,
        history,
      );
    const beliefs = { scope: scopeOf(base), policy: DEFAULT_BELIEF_POLICY, history: [] };
    const learned = fold(base, first, beliefs);
    const state = learned.state;
    const walking = act(
      { ...base, partition: { ...base.partition, state, revision: state.revision } },
      "movement.start",
      startPayload(peer, toPose(4000n, 0n), { observeUntil: state.simulationTime }),
      "walk",
    );
    if (!walking.ok) throw new Error(JSON.stringify(walking.error));
    const next = {
      ...base,
      partition: {
        ...base.partition,
        state: walking.result.state,
        revision: walking.result.state.revision,
      },
      schedules: walking.result.schedules.map((q) => ({
        ...q,
        dueAt: (walking.result.state.simulationTime + 5000n) as SimTimeMs,
      })),
    };
    const ordinary = act(
      next,
      "resource.consume",
      { schemaVersion: 1, objectId: "dish", consumerId: speaker, kind: "food", quantity: 1 },
      "last-unit",
    );
    const last = demonstrate(next, "dish", learner, "last-unit");
    if (!ordinary.ok || !last.ok) throw new Error("last unit refused");
    expect(ordinary.result.scheduleMutations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "upsert", dueAt: next.partition.state.simulationTime }),
      ]),
    );
    expect(last.result.scheduleMutations).toEqual(ordinary.result.scheduleMutations);
    expect(last.result.schedules).toEqual(ordinary.result.schedules);
    const revised = fold(next, last, { ...beliefs, history: learned.revisions });
    expect(
      revised.revisions.find((r) => r.payload.provenance.ownerActorId === learner)?.payload,
    ).toMatchObject({ revision: 2, evidence: "contradicts", status: "contradicted" });
  });
  it("performs the meal when missed and emits nothing for an invalid physical action", async () => {
    const views = [
      [false, { subscribers: [learner] }],
      [true, { attention: [{ observerId: learner, modality: "social" }] }],
      [true, { access: [{ observerId: learner, effect: "reduce" }] }],
    ] as const;
    for (const [near, overrides] of views) {
      const base = await fixture(near);
      const view = { ...perception, policy: { ...perception.policy, ...overrides } };
      const result = demonstrate(base);
      if (!result.ok) throw new Error(JSON.stringify(result.error));
      const folded = foldWorldCognition(
        base.partition.state,
        sources(result, "demonstrate-meal"),
        view,
        { scope: scopeOf(base), policy: DEFAULT_BELIEF_POLICY, history: [] },
      );
      expect(result.result.events.at(-1)?.type).toBe("social.demonstrated");
      expect(folded.state.entities.find((e) => e.objectId === "dish")?.resource?.quantity).toBe(1);
      // A reduced view of a demonstration given to the learner is still directly given testimony:
      // it is remembered under the testimony fast path, though it teaches nothing.
      expect(
        folded.perceptions.flatMap(({ draft }) =>
          draft.actorId === learner && draft.type === "EpisodeRecorded"
            ? [(draft.payload as { salience: { policyVersion: string } }).salience.policyVersion]
            : [],
        ),
      ).toEqual("access" in overrides ? ["clockgrove-testimony-salience@1"] : []);
      expect(folded.revisions.some((r) => r.payload.provenance.ownerActorId === learner)).toBe(
        false,
      );
    }
    const base = await fixture();
    for (const holder of [{ x: 4000000n }, { spaceId: "elsewhere" as SpaceId }])
      expect(demonstrate(await fixture(true, holder))).toMatchObject({
        ok: false,
        error: { path: "payload.objectId" },
      });
    expect(demonstrate(base, "porch")).toMatchObject({ ok: false });
    expect(demonstrate(base, "dish", "absent")).toMatchObject({ ok: false });
    expect(
      base.partition.state.entities.find((e) => e.objectId === "dish")?.resource?.quantity,
    ).toBe(2);
  });
});

describe("Tell through ordinary world command validation", () => {
  it("teaches attributed instruction through presence and perception without upgrading testimony", async () => {
    const base = await fixture();
    const payload = {
      ...claim,
      topic: "rain shelter",
      learningGoal: "stay dry",
      evidence: ["elder-visit"],
    };
    const teach = (input: WorldKernelInput) => act(input, "social.teach", payload, "teach-porch");
    const result = teach(base);
    expect(result.ok).toBe(true);
    const events = sources(result, "teach-porch");
    const { schemaVersion: _schemaVersion, ...instruction } = payload;
    expect(events[0]?.kernelEvent).toMatchObject({ type: "social.taught", payload: instruction });
    const folded = foldWorldCognition(base.partition.state, events, perception, {
      policy: DEFAULT_BELIEF_POLICY,
      scope: scopeOf(base),
      history: [],
    });
    expect(folded.revisions[0]?.payload).toMatchObject({
      confidence: 3750,
      provenance: { acquisition: "testimony", epistemic: "hearsay" },
    });
    expect(teach(await fixture(false))).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: "payload.recipientId" },
    });
  });

  it("forms private testimony only for the listener and multiplies stranger trust on transmission", async () => {
    const base = await fixture();
    const first = told(base, "tell-one");
    const firstEvents = sources(first, "tell-one");
    expect(firstEvents.map(({ kernelEvent }) => kernelEvent.type)).toEqual(["social.told"]);
    const scope = scopeOf(base);
    const beliefs = { policy: DEFAULT_BELIEF_POLICY, scope, history: [] };
    const firstFold = foldWorldCognition(base.partition.state, firstEvents, perception, beliefs);
    expect(firstFold.perceptions.map(({ draft }) => [draft.actorId, draft.type])).toEqual([
      [learner, "PerceptionRecorded"],
      [learner, "EpisodeRecorded"],
      [learner, "BeliefRevised"],
    ]);
    const episode = decodeEpisodeRecorded(firstFold.perceptions[1]?.draft.payload);
    expect(episode.label).toBe("hearsay");
    expect(firstFold.revisions[0]?.payload).toMatchObject({
      confidence: 3750,
      proposition: { subject: "porch", relation: "shelters", object: learner },
      provenance: { acquisition: "testimony", epistemic: "hearsay", ownerActorId: learner },
      episodeId: episode.episodeId,
      previousRevisionId: null,
    });

    const afterFirst = {
      ...base,
      partition: { ...base.partition, state: firstFold.state, revision: firstFold.state.revision },
    };
    const repeat = sources(told(afterFirst, "tell-repeat"), "tell-repeat");
    const repeated = foldWorldCognition(firstFold.state, repeat, perception, {
      ...beliefs,
      history: firstFold.revisions,
    });
    expect(repeated.revisions).toEqual([]);

    const second = sources(
      told(afterFirst, "tell-two", learner, { ...claim, recipientId: peer }),
      "tell-two",
    );
    const combined = foldWorldCognition(
      base.partition.state,
      [...firstEvents, ...second],
      perception,
      beliefs,
    );
    expect(
      combined.revisions.map(({ payload }) => [payload.confidence, payload.provenance.epistemic]),
    ).toEqual([
      [3750, "hearsay"],
      [1875, "hearsay"],
    ]);
    expect(
      combined.revisions[1]?.payload.provenance.sources.find(({ kind }) => kind === "event")?.id,
    ).toBe(second[0]?.eventId);
  });

  it("weights policy testimony confidence independently of firsthand confidence on each transmission", async () => {
    const base = await fixture();
    const policy = decodeBeliefPolicy(
      { ...DEFAULT_BELIEF_POLICY_RESOURCE, initialConfidence: 9000, testimonyConfidence: 6000 },
      "test.belief@1",
    );
    const { testimonyConfidence: _testimony, ...missingConfidence } =
      DEFAULT_BELIEF_POLICY_RESOURCE;
    expect(() => decodeBeliefPolicy(missingConfidence, "test.belief@1")).toThrow(
      "policy.testimonyConfidence: missing member",
    );
    const firstEvents = sources(told(base, "policy-tell"), "policy-tell");
    const beliefs = { policy, scope: scopeOf(base), history: [] };
    const first = foldWorldCognition(base.partition.state, firstEvents, perception, beliefs);
    const afterFirst = {
      ...base,
      partition: { ...base.partition, state: first.state, revision: first.state.revision },
    };
    const secondEvents = sources(
      told(afterFirst, "policy-retell", learner, { ...claim, recipientId: peer }),
      "policy-retell",
    );
    const combined = foldWorldCognition(
      base.partition.state,
      [...firstEvents, ...secondEvents],
      perception,
      beliefs,
    );
    expect(
      combined.revisions.map(({ payload }) => [payload.confidence, payload.provenance.acquisition]),
    ).toEqual([
      [3000, "testimony"],
      [1500, "testimony"],
    ]);
    expect(() =>
      decodeBeliefPolicy(
        { ...DEFAULT_BELIEF_POLICY_RESOURCE, testimonyConfidence: 10001 },
        "test.belief@1",
      ),
    ).toThrow("policy.testimonyConfidence");
  });

  it("uses prior listener-to-teller trust instead of the reverse edge or equal-time later evidence", async () => {
    const base = await fixture();
    const scope = scopeOf(base);
    const policy = {
      ...DEFAULT_RELATIONSHIP_POLICY,
      evidence: {
        ...DEFAULT_RELATIONSHIP_POLICY.evidence,
        presence: { ...DEFAULT_RELATIONSHIP_POLICY.evidence.presence, trust: 4000 },
      },
    };
    const edge = (
      fromActorId: string,
      toActorId: string,
      revision: number,
      history: Parameters<typeof reviseRelationship>[0],
    ) =>
      reviseRelationship(
        history,
        {
          kind: "presence",
          fromActorId,
          toActorId,
          simulationTime: 0,
          perceptionId: `perception-${revision}`,
          sourceEventId: `event-${revision}`,
          sources: [{ kind: "event", id: `event-${revision}`, revision }],
        },
        "trust",
        policy,
        scope,
      );
    const earlier = edge(learner, speaker, 0, []);
    const reverse = edge(speaker, learner, 0, []);
    if (earlier === undefined || reverse === undefined) throw new Error("missing trust edge");
    const historyRevision = (draft: typeof earlier) => ({
      timelineId: scope.timelineId,
      payload: draft.payload as unknown as Parameters<
        typeof reviseRelationship
      >[0][number]["payload"],
    });
    const later = edge(learner, speaker, 3, [historyRevision(earlier)]);
    if (later === undefined) throw new Error("missing future edge revision");
    const events = sources(told(base, "tell-trusted"), "tell-trusted");
    const folded = foldWorldCognition(
      base.partition.state,
      events,
      perception,
      {
        scope,
        policy: DEFAULT_BELIEF_POLICY,
        history: [],
      },
      {
        scope,
        policy,
        history: [historyRevision(earlier), historyRevision(reverse), historyRevision(later)],
        decayUntil: 0,
        decayCommandId: "tell-trusted",
      },
    );
    expect(folded.revisions[0]?.payload.confidence).toBe(6750);
  });

  it("links a teller's claim to the listener's later firsthand revision", async () => {
    const base = await fixture();
    const statement = sources(
      told(base, "dish-claim", speaker, {
        ...claim,
        subjectId: "dish",
        relation: "relieves-hunger",
      }),
      "dish-claim",
    );
    const beliefs = { policy: DEFAULT_BELIEF_POLICY, scope: scopeOf(base), history: [] };
    const heard = foldWorldCognition(base.partition.state, statement, perception, beliefs);
    const after = {
      ...base,
      partition: { ...base.partition, state: heard.state, revision: heard.state.revision },
    };
    const meal = executeWorldKernel(
      movementInput(
        after,
        "resource.consume",
        {
          schemaVersion: 1,
          objectId: "dish",
          kind: "food",
          quantity: 1,
          consumerId: learner,
        },
        "taste-dish",
      ),
      { mode: "test" },
    );
    const direct = foldWorldCognition(heard.state, sources(meal, "taste-dish"), perception, {
      ...beliefs,
      history: heard.revisions,
    });
    const revised = direct.revisions[0]?.payload;
    expect(revised).toMatchObject({
      confidence: 4750,
      revision: 2,
      previousRevisionId: heard.perceptions.find(({ draft }) => draft.type === "BeliefRevised")
        ?.draft.eventId,
      provenance: { acquisition: "direct-perception", epistemic: "direct" },
    });
    expect(revised?.provenance.sources.find(({ kind }) => kind === "event")?.id).toBe(
      sources(meal, "taste-dish")[0]?.eventId,
    );
  });

  it("refuses an absent recipient and gives no testimony to an inattentive listener", async () => {
    const absent = told(await fixture(false), "tell-absent");
    expect(absent).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: "payload.recipientId" },
    });

    const base = await fixture();
    const events = sources(told(base, "tell-unheard"), "tell-unheard");
    const folded = foldWorldCognition(
      base.partition.state,
      events,
      {
        ...perception,
        policy: { ...perception.policy, attention: [{ observerId: learner, modality: "social" }] },
      },
      {
        policy: DEFAULT_BELIEF_POLICY,
        scope: scopeOf(base),
        history: [],
      },
    );
    expect(folded.revisions).toEqual([]);
    expect(folded.perceptions.map(({ draft }) => [draft.type, draft.payload.detailLevel])).toEqual([
      ["PerceptionRecorded", "none"],
    ]);
  });
});

describe("Teaching choice through the public simulation owner", () => {
  it("chooses from directed trust and Personality, executes once and keeps testimony attributed", async () => {
    const { template } = await utilityWorld(
      WITH({
        actors: [
          [speaker, null],
          [learner, null],
        ],
        items: [shelter("porch", [4000, 0]), food("dish", [0, 0], 2)],
      }),
    );
    const candidates: readonly TeachingCandidate[] = [
      { type: "social.tell", payload: claim },
      {
        type: "social.teach",
        payload: {
          ...claim,
          topic: "shelter",
          learningGoal: "stay dry",
          evidence: ["elder-visit"],
        },
      },
      {
        type: "social.demonstrate",
        payload: { schemaVersion: 1, recipientId: learner, objectId: "dish", kind: "food" },
      },
      {
        type: "social.lead",
        payload: { schemaVersion: 1, recipientId: learner, destinationId: "porch" },
      },
    ];
    const choose = (
      style: string | undefined,
      traits: readonly string[] = [],
      choice: Partial<TeachingChoiceInput> = {},
      base = template,
    ) => {
      const state = createWorldState({
        ...base.partition.state,
        entities: base.partition.state.entities.map((entity) =>
          entity.objectId !== speaker
            ? entity
            : {
                ...entity,
                selectedAction: { kind: "seek-shelter", targetObjectId: "porch" as ObjectId },
                ...(style === undefined
                  ? {}
                  : {
                      personality: personalitySchema.parse({
                        traits,
                        communicationStyle: style,
                        preferences: [],
                        aversions: [],
                      }),
                    }),
              },
        ),
      });
      const prepared = movementInput(
        {
          ...base,
          attribution: { ...base.attribution, effectiveActorId: speaker },
          input:
            base.input.kind === "command"
              ? {
                  kind: "command",
                  command: {
                    ...base.input.command,
                    attribution: { ...base.input.command.attribution, effectiveActorId: speaker },
                  },
                }
              : base.input,
          partition: { ...base.partition, state, revision: state.revision },
        },
        "social.tell",
        claim,
        "choice",
      );
      return executeTeachingChoice(
        prepared as WorldKernelInput,
        { recipientId: learner, candidates, ...choice },
        { mode: "test" },
      );
    };
    for (const [style, expected, event] of [
      [undefined, "social.tell", "social.told"],
      ["teach", "social.teach", "social.taught"],
      ["demonstrate", "social.demonstrate", "social.demonstrated"],
      ["lead", "social.lead", "social.lead-offered"],
    ] as const) {
      const result = choose(style);
      expect(result.choice).toEqual({
        actorId: speaker,
        recipientId: learner,
        trust: 5000,
        preferred: expected,
        selected: expected,
      });
      expect(result.outcome.ok).toBe(true);
      const events = sources(result.outcome, "choice");
      const teaching = events.find(({ kernelEvent }) => kernelEvent.type === event);
      expect(teaching?.kernelEvent).toMatchObject({
        commandId: "choice",
        attribution: { effectiveActorId: speaker },
      });
      expect(choose(style)).toEqual(result);
      if (expected === "social.tell" || expected === "social.teach") {
        const folded = foldWorldCognition(template.partition.state, events, perception, {
          scope: scopeOf(template),
          policy: DEFAULT_BELIEF_POLICY,
          history: [],
        });
        expect(folded.revisions[0]?.payload).toMatchObject({
          confidence: 3750,
          provenance: { acquisition: "testimony", epistemic: "hearsay", ownerActorId: learner },
        });
        expect(folded.revisions[0]?.payload.provenance.sources).toContainEqual(
          expect.objectContaining({ kind: "event", id: teaching?.eventId }),
        );
      }
    }
    for (const [trait, expected] of [
      ["patient", "social.teach"],
      ["hands-on", "social.demonstrate"],
      ["guiding", "social.lead"],
    ] as const)
      expect(choose("plain", [trait]).choice?.selected).toBe(expected);
    expect(choose("tell", ["guiding"]).choice?.selected).toBe("social.tell");
    expect(choose("unrecognized").choice?.selected).toBe("social.tell");

    const policy = {
      ...DEFAULT_RELATIONSHIP_POLICY,
      evidence: {
        ...DEFAULT_RELATIONSHIP_POLICY.evidence,
        presence: { ...DEFAULT_RELATIONSHIP_POLICY.evidence.presence, trust: -4000 },
      },
    };
    const edge = reviseRelationship(
      [],
      {
        kind: "presence",
        fromActorId: learner,
        toActorId: speaker,
        simulationTime: Number(template.partition.state.simulationTime),
        perceptionId: "prior",
        sourceEventId: "prior",
        sources: [{ kind: "event", id: "prior", revision: 0 }],
      },
      "trust",
      policy,
      scopeOf(template),
    );
    if (!edge) throw new Error("missing trust edge");
    const prior = {
      timelineId: template.partition.state.timelineId,
      payload: edge.payload as unknown as Parameters<
        typeof reviseRelationship
      >[0][number]["payload"],
    };
    const relationships = { policy, history: [prior] };
    expect(choose("teach", [], { relationships }).choice).toMatchObject({
      trust: 1000,
      preferred: "social.teach",
      selected: "social.demonstrate",
    });
    expect(
      choose("teach", [], {
        relationships,
        candidates: candidates.filter((c) => c.type !== "social.demonstrate"),
      }).choice?.selected,
    ).toBe("social.lead");
    expect(
      choose("teach", [], { relationships, candidates: candidates.slice(0, 2) }).choice?.selected,
    ).toBe("social.teach");
    expect(choose("lead", [], { candidates: candidates.slice(0, 2) }).choice?.selected).toBe(
      "social.tell",
    );
    for (const payload of [
      { ...prior.payload, simulationTime: Number(template.partition.state.simulationTime) + 1 },
      {
        ...prior.payload,
        provenance: {
          ...prior.payload.provenance,
          sources: [
            {
              kind: "event" as const,
              id: "next",
              revision: Number(template.partition.revision) + 1,
            },
          ],
        },
      },
      { ...prior.payload, relationshipId: "reverse-edge" },
    ])
      expect(
        choose("teach", [], { relationships: { policy, history: [{ ...prior, payload }] } }).choice,
      ).toMatchObject({ trust: 5000, selected: "social.teach" });
    for (const disabled of [
      { ...policy, relationships: false },
      { ...policy, optOutActors: [learner] },
    ])
      expect(
        choose("teach", [], { relationships: { policy: disabled, history: [prior] } }).choice,
      ).toMatchObject({ trust: 5000, selected: "social.teach" });
    const decayed = { ...prior, payload: { ...prior.payload, magnitude: 5100 } };
    const laterState = createWorldState({
      ...template.partition.state,
      simulationTime: (template.partition.state.simulationTime +
        BigInt(policy.decayIntervalMs * 2)) as SimTimeMs,
    });
    expect(
      choose(
        "teach",
        [],
        { relationships: { policy, history: [decayed] } },
        { ...template, partition: { ...template.partition, state: laterState } },
      ).choice,
    ).toMatchObject({ trust: 4900, selected: "social.demonstrate" });

    for (const malformed of [
      [],
      [candidates[0]!, candidates[0]!],
      [{ type: "social.tell" as const, payload: { ...claim, recipientId: peer } }],
    ])
      expect(choose("tell", [], { candidates: malformed })).toEqual({
        choice: null,
        outcome: {
          ok: false,
          error: { code: "invalid-input", path: "choice.candidates" },
        },
      });
    const refused = choose("demonstrate", [], {
      candidates: [
        candidates[0]!,
        {
          type: "social.demonstrate",
          payload: { schemaVersion: 1, recipientId: learner, objectId: "porch", kind: "food" },
        },
      ],
    });
    expect(refused.choice?.selected).toBe("social.demonstrate");
    expect(refused.outcome).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: "payload.objectId" },
    });
    expect(
      template.partition.state.entities.find((e) => e.objectId === "dish")?.resource?.quantity,
    ).toBe(2);
  });
});

describe("Deadline promises through ordinary world commands", () => {
  it("round-trips a pending promise through JSON world input", () => {
    const sample = utilitySample(
      WITH({
        actors: [
          [speaker, null],
          [learner, null],
        ],
      }),
    );
    const pending = {
      promiseId: "json-promise",
      promisorId: speaker,
      recipientId: learner,
      text: "Meet at the porch",
      createdAt: "0",
      deadline: "1000",
    };
    sample.initialState.promises = [pending];
    const decoded = decodeWorldScenario(JSON.parse(JSON.stringify(sample)), "a".repeat(64));
    expect(decoded.initialState.promises).toEqual([{ ...pending, createdAt: 0n, deadline: 1000n }]);
    sample.initialState = JSON.parse(
      JSON.stringify(decoded.initialState, (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    );
    expect(decodeWorldScenario(sample, "a".repeat(64)).initialState).toEqual(decoded.initialState);
  });
  it("admits pending promises only between creation and deadline, including equality", async () => {
    const initial = (await fixture()).partition.state;
    const pending = {
      promiseId: "clock-boundary",
      promisorId: speaker as ObjectId,
      recipientId: learner as ObjectId,
      text: "Meet at the porch",
      createdAt: 1n as SimTimeMs,
      deadline: 2n as SimTimeMs,
    };
    for (const simulationTime of [0n, 3n]) {
      expect(() =>
        createWorldState({
          ...initial,
          simulationTime: simulationTime as SimTimeMs,
          promises: [pending],
        }),
      ).toThrowError(new DomainValidationError("state.promises[0].deadline", "invalid promise"));
    }
    for (const simulationTime of [1n, 2n]) {
      expect(
        createWorldState({
          ...initial,
          simulationTime: simulationTime as SimTimeMs,
          promises: [pending],
        }).promises,
      ).toEqual([pending]);
    }
  });

  it("refuses malformed Unicode promises before recording facts", async () => {
    const base = await fixture();
    const fields = {
      schemaVersion: 1,
      recipientId: learner,
      deadline: (base.simulationTime + 1000n) as SimTimeMs,
    };
    for (const text of ["hello\ud800", "hello\udc00"]) {
      expect(act(base, "social.promise", { ...fields, text }, "malformed")).toMatchObject({
        ok: false,
        error: { code: "invalid-input", path: "payload.text" },
      });
      expect(() =>
        createWorldState({
          ...base.partition.state,
          promises: [
            {
              promiseId: "malformed",
              promisorId: speaker as ObjectId,
              recipientId: learner as ObjectId,
              text,
              createdAt: base.simulationTime,
              deadline: fields.deadline,
            },
          ],
        }),
      ).toThrowError(new DomainValidationError("state.promises[0].text", "invalid promise"));
    }
    const valid = act(
      base,
      "social.promise",
      { ...fields, text: "Meet at the porch 🌳" },
      "unicode",
    );
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error("valid Unicode promise refused");
    expect(valid.result.state.promises?.[0]?.text).toBe("Meet at the porch 🌳");
  });

  it("records attributed kept, broken and expired facts and replays bounded catch-up", async () => {
    const initial = await fixture();
    let base = initial;
    const events: WorldEvent[] = [];
    const apply = (type: string, fields: object, id: string, actor = speaker) => {
      const outcome = act(base, type, { schemaVersion: 1, ...fields }, id, actor);
      expect(outcome.ok ? null : outcome.error).toBeNull();
      if (!outcome.ok) throw new Error("promise command refused");
      events.push(...outcome.result.events);
      base = {
        ...base,
        partition: {
          ...base.partition,
          state: outcome.result.state,
          revision: outcome.result.state.revision,
        },
        schedules: outcome.result.schedules,
        randomState: outcome.result.updatedRandomState,
        simulationTime: outcome.result.state.simulationTime,
      };
      return outcome.result;
    };
    const deadline = (base.simulationTime + 1000n) as SimTimeMs;
    const fields = { recipientId: learner, text: "Meet at the porch", deadline };
    const expiredIds = Array.from(
      { length: 13 },
      (_, index) => `expired-${String(index).padStart(2, "0")}`,
    );
    for (const id of ["kept", "broken", ...expiredIds]) apply("social.promise", fields, id);
    expect(events[0]).toMatchObject({
      type: "social.promised",
      attribution: { effectiveActorId: speaker },
      payload: {
        promiseId: "kept",
        promisorId: speaker,
        recipientId: learner,
        text: fields.text,
        deadline,
        createdAt: initial.simulationTime,
      },
    });
    expect(
      act(base, "social.promise-keep", { schemaVersion: 1, promiseId: "kept" }, "foreign", learner),
    ).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: "payload.promiseId" },
    });
    expect(
      act(base, "social.promise", { schemaVersion: 1, ...fields, text: "no\u0000text" }, "nul"),
    ).toMatchObject({ ok: false, error: { code: "invalid-input", path: "payload.text" } });
    apply("social.promise-keep", { promiseId: "kept" }, "keep");
    apply("social.promise-break", { promiseId: "broken" }, "break");
    expect(
      act(base, "social.promise-break", { schemaVersion: 1, promiseId: "kept" }, "terminal"),
    ).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: "payload.promiseId" },
    });
    expect(base.partition.state.promises?.map((p) => p.promiseId)).toEqual(expiredIds);
    const run = (maxEvents: number, targetTime = deadline + 1n) => {
      let input = movementInput(
        base,
        "world.advance",
        { schemaVersion: 1, targetTime, maxInputs: 1024, maxEvents },
        "expire-promises",
      ) as WorldKernelInput;
      const journal: WorldEvent[] = [];
      for (let calls = 0; calls < 20; calls++) {
        const outcome = executeWorldKernel(input, { mode: "test" });
        expect(outcome.ok ? null : outcome.error).toBeNull();
        if (!outcome.ok) throw new Error("expiry refused");
        const result = outcome.result;
        journal.push(...result.events);
        if (result.complete) return { journal, state: result.state, calls: calls + 1 };
        input = {
          ...input,
          simulationTime: result.state.simulationTime,
          partition: { ...input.partition, state: result.state, revision: result.state.revision },
          schedules: result.schedules,
          randomState: result.updatedRandomState,
          ...(result.continuation === undefined ? {} : { continuation: result.continuation }),
        };
      }
      throw new Error("promise continuation did not finish");
    };
    const originalValidate: typeof promiseValidation.validateWorldPromises =
      promiseValidation.validateWorldPromises;
    let promiseValidations = 0;
    const validator = vi
      .spyOn(promiseValidation, "validateWorldPromises")
      .mockImplementation((value, time) => {
        if (Array.isArray(value)) promiseValidations += value.length;
        return originalValidate(value, time);
      });
    const originalRecord: typeof promiseValidation.validateWorldPromise =
      promiseValidation.validateWorldPromise;
    const recordValidator = vi
      .spyOn(promiseValidation, "validateWorldPromise")
      .mockImplementation((value, index, time) => {
        promiseValidations++;
        return originalRecord(value, index, time);
      });
    let full: ReturnType<typeof run>;
    try {
      full = run(4096);
    } finally {
      validator.mockRestore();
      recordValidator.mockRestore();
    }
    expect(promiseValidations).toBeLessThanOrEqual(expiredIds.length);
    const bounded = run(12);
    expect(bounded.calls).toBeGreaterThan(1);
    expect(bounded.journal).toEqual(full.journal);
    expect(
      full.journal
        .filter((e) => e.type === "social.promise-expired")
        .map((e) => [e.payload.promiseId, e.simulationTime]),
    ).toEqual(expiredIds.map((id) => [id, deadline]));
    expect(full.state.promises).toEqual([]);
    expect(run(4096, deadline).state.promises).toEqual([]);
    expect(events.map((e) => e.type)).toEqual([
      ...Array.from({ length: 15 }, () => "social.promised"),
      "social.promise-kept",
      "social.promise-broken",
    ]);
    expect(replayWorldEvents(initial.partition.state, [...events, ...full.journal])).toEqual(
      full.state,
    );
  });
});
