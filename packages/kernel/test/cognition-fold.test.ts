// test-tier: 0
// test-seconds: 0.1
// test-claim: Folding events revises the keeper's belief in the dish from its meals, once

import type {
  BeliefRevisedPayload,
  EpisodeRecordedPayload,
  ObjectId,
  SimTimeMs,
} from "@clockgrove/contracts";
import { fixedPoint, type WorldEvent, type WorldState } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import {
  type BeliefPolicy,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  episodeIdOf,
  foldWorldCognition,
  type PerceptionSourceEvent,
  perceiveWorldCognition,
  reviseBelief,
  reviseWorldRelationships,
  type WorldPerceptionPolicy,
  worldLearnedCognition,
  worldPerceptions,
} from "../src/index.js";
import { executeWorldKernel } from "../src/world.js";
import { movementInput, mover, spatialFixture, startPayload, toPose } from "./spatial.scenario.js";

// Issue 485: the pure belief fold turns a keeper's meals into belief revisions.

const KEEPER = "keeper";
const PERCEPTION: WorldPerceptionPolicy = {
  policyVersion: "fixture.perception@1",
  actors: [KEEPER],
  modality: "sight",
  modalities: {},
  policy: {
    version: 3,
    modalities: [{ modality: "sight", range: 20000 }],
    access: [],
    attention: [],
    occlusions: [],
    subscribers: [],
    viewers: [],
  },
};
const SCOPE = { worldId: "world-a", timelineId: "timeline-main" };

async function meals(
  consumer = KEEPER,
): Promise<{ state: WorldState; events: PerceptionSourceEvent[] }> {
  const seeking = { kind: "seek-food", targetObjectId: "dish" as ObjectId } as const;
  const actor = {
    integratedAt: 0n,
    meters: [
      { name: "hunger", value: 5000, remainder: 0n, perInterval: 0 },
      { name: "wetness", value: 0, remainder: 0n, perInterval: 0 },
    ],
  };
  const input = await spatialFixture([
    mover(
      KEEPER,
      [4000n, 0n],
      consumer === KEEPER ? {} : ({ actor, selectedAction: seeking } as never),
    ),
    ...(consumer === KEEPER ? [] : [mover(consumer, [4050n, 0n])]),
    mover("dish", [4100n, 0n], { resource: { kind: "food", quantity: 2 } }),
  ]);
  const state = input.partition.state;
  const meal = (index: number): PerceptionSourceEvent => ({
    eventId: `event-meal-${index}`,
    commandId: `command-meal-${index}`,
    kernelEvent: {
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      simulationTime: (state.simulationTime + BigInt(index * 1000)) as SimTimeMs,
      attribution: input.attribution,
      policyVersions: input.policies.policyVersions,
      schemaVersion: 1,
      type: "resource.consumed",
      payload: {
        objectId: "dish" as ObjectId,
        kind: "food",
        quantity: 1,
        consumerId: consumer as ObjectId,
      },
    } as WorldEvent,
  });
  return { state, events: [meal(1), meal(2)] };
}

const beliefs = (policy: BeliefPolicy, history = [] as never[]) => ({
  policy,
  scope: SCOPE,
  history,
});

describe("foldWorldCognition", () => {
  it("revises the keeper's belief in the dish from its meals, once", async () => {
    const { state, events } = await meals();
    const folded = foldWorldCognition(state, events, PERCEPTION, beliefs(DEFAULT_BELIEF_POLICY));
    expect(folded.perceptions.map(({ draft }) => draft.type)).toEqual([
      "PerceptionRecorded",
      "EpisodeRecorded",
      "BeliefRevised",
      "PerceptionRecorded",
      "EpisodeRecorded",
      "BeliefRevised",
    ]);
    // The perceptions and episodes are exactly those foldWorldPerceptions records.
    expect(folded.perceptions.filter(({ draft }) => draft.type !== "BeliefRevised")).toEqual(
      worldPerceptions(state, events, PERCEPTION),
    );
    const [first, second] = folded.revisions.map(({ payload }) => payload);
    expect(first).toMatchObject({
      revision: 1,
      confidence: 7500,
      status: "active",
      evidence: "supports",
      previousRevisionId: null,
      episodeId: episodeIdOf("event-meal-1", KEEPER),
      proposition: { subject: "dish", relation: "relieves-hunger", object: KEEPER },
    });
    expect(second).toMatchObject({
      revision: 2,
      confidence: 2500,
      status: "contradicted",
      evidence: "contradicts",
      previousRevisionId: folded.perceptions[2]?.draft.eventId,
      episodeId: episodeIdOf("event-meal-2", KEEPER),
    });
    expect(folded.revisions.map(({ timelineId }) => timelineId)).toEqual([
      "timeline-main",
      "timeline-main",
    ]);

    const again = foldWorldCognition(
      state,
      events,
      PERCEPTION,
      beliefs(DEFAULT_BELIEF_POLICY, folded.revisions as never[]),
    );
    expect(again.revisions).toEqual([]);
    expect(again.perceptions.map(({ draft }) => draft.type)).toEqual([
      "PerceptionRecorded",
      "EpisodeRecorded",
      "PerceptionRecorded",
      "EpisodeRecorded",
    ]);
  });

  it("revises nothing with learning off", async () => {
    const { state, events } = await meals();
    const off: BeliefPolicy = { ...DEFAULT_BELIEF_POLICY, learning: false };
    const folded = foldWorldCognition(state, events, PERCEPTION, beliefs(off));
    expect(folded.revisions).toEqual([]);
    expect(folded.perceptions).toEqual(worldPerceptions(state, events, PERCEPTION));
  });

  it("only credits the arriving actor for its own full observation of the protective shelter it sought in rain", async () => {
    const base = await spatialFixture([
      mover(KEEPER, [4000n, 0n]),
      mover("porch", [4100n, 0n], { shelter: { rainProtection: 8000 } }),
      mover("observer", [4100n, 0n]),
      mover("origin-cover", [4000n, 0n], { shelter: { rainProtection: 10000 } }),
    ]);
    const arrivals = (x: bigint) => {
      const walked = executeWorldKernel(
        movementInput(base, "movement.start", startPayload(KEEPER, toPose(x, 0n)), "visit"),
        { mode: "test" },
      );
      if (!walked.ok) throw new Error(walked.error.code);
      const events = walked.result.events.map((kernelEvent, index) => ({
        eventId: `arrival-${index}`,
        commandId: "visit",
        kernelEvent,
      }));
      expect(events.some(({ kernelEvent }) => kernelEvent.type === "movement.completed")).toBe(
        true,
      );
      return events;
    };
    const walked = arrivals(4100n);
    const remained = arrivals(4000n);
    const selectedAction = { kind: "seek-shelter", targetObjectId: "porch" as ObjectId } as const;
    const perception = { ...PERCEPTION, actors: [KEEPER, "observer"] };
    const visit = (
      rainIntensity: number,
      rainProtection: number,
      shelterAt = 4100n,
      seeking = true,
      coverRadius = 0n,
      events = walked,
    ) => {
      const state = {
        ...base.partition.state,
        weather: { rainIntensity },
        entities: base.partition.state.entities.map((entity) => {
          if (entity.objectId === "porch")
            return mover("porch", [shelterAt, 0n], {
              shelter: { rainProtection, coverRadius: fixedPoint(coverRadius) },
            });
          if (entity.objectId === KEEPER && seeking)
            return {
              ...entity,
              selectedAction,
              actor: {
                integratedAt: 0n,
                meters: [
                  { name: "wetness", value: 5000, remainder: 0n, perInterval: 0, rain: true },
                ],
              },
            };
          return entity;
        }),
      } as WorldState;
      return foldWorldCognition(state, events, perception, beliefs(DEFAULT_BELIEF_POLICY))
        .revisions;
    };
    expect(
      visit(7500, 8000).map(({ payload }) => [
        payload.proposition,
        payload.provenance.ownerActorId,
      ]),
    ).toEqual([[{ subject: "porch", relation: "shelters", object: KEEPER }, KEEPER]]);
    // Crossing out of one shelter and into another gives evidence of the specific destination.
    // Moving wholly within that destination's cover, including a zero-distance arrival, does not.
    expect(visit(7500, 8000, 4100n, true, 150n)).toEqual([]);
    expect(visit(7500, 8000, 4000n, true, 0n, remained)).toEqual([]);
    expect(visit(0, 8000)).toEqual([]);
    expect(visit(7500, 0)).toEqual([]);
    expect(visit(7500, 8000, 5000n)).toEqual([]);
    expect(visit(7500, 8000, 4100n, false)).toEqual([]);
  });

  // Issue 540: a visit that finds the sought dish empty contradicts the belief that sent the keeper.
  it("contradicts the keeper's belief in the dish when it arrives to find the dish empty", async () => {
    const actor = {
      integratedAt: 0n,
      meters: [
        { name: "hunger", value: 5000, remainder: 0n, perInterval: 0 },
        { name: "wetness", value: 0, remainder: 0n, perInterval: 0 },
      ],
    };
    const seeking = { kind: "seek-food", targetObjectId: "dish" as ObjectId } as const;
    const base = await spatialFixture([
      mover(KEEPER, [4000n, 0n]),
      mover("dish", [4100n, 0n], { resource: { kind: "food", quantity: 0 } } as never),
    ]);
    const walk = startPayload(KEEPER, toPose(4100n, 0n));
    const outcome = executeWorldKernel(movementInput(base, "movement.start", walk, "walk"), {
      mode: "test",
    });
    if (!outcome.ok) throw new Error(outcome.error.code);
    const events = outcome.result.events.map((kernelEvent, index) => ({
      eventId: `event-walk-${index}`,
      commandId: "command-walk",
      kernelEvent,
    }));
    const arrived = events.find(({ kernelEvent }) => kernelEvent.type === "movement.completed");
    // An earlier meal formed the belief at the initial confidence.
    const formed = reviseBelief(
      [],
      { episodeId: "episode:meal", simulationTime: 0, provenance: { sources: [] } },
      KEEPER,
      { relation: "relieves-hunger", subject: "dish", evidence: "supports" },
      DEFAULT_BELIEF_POLICY,
      SCOPE,
    );
    const history = [
      { timelineId: SCOPE.timelineId, payload: formed?.payload as unknown as BeliefRevisedPayload },
    ];
    // The walk is the keeper's seek-food intent (a needs actor would also need a decision schedule).
    const state = {
      ...base.partition.state,
      entities: base.partition.state.entities.map((entity) =>
        entity.objectId === KEEPER ? { ...entity, actor, selectedAction: seeking } : entity,
      ),
    } as WorldState;
    const folded = foldWorldCognition(
      state,
      events,
      PERCEPTION,
      beliefs(DEFAULT_BELIEF_POLICY, history as never[]),
    );
    const episodes = folded.perceptions
      .filter(({ draft }) => draft.type === "EpisodeRecorded")
      .map(({ draft }) => draft.payload as unknown as EpisodeRecordedPayload);
    expect(episodes).toEqual([
      expect.objectContaining({
        sourceEventId: arrived?.eventId,
        sourceEventType: "movement.completed",
        participants: [KEEPER, "dish"],
        salience: expect.objectContaining({ score: 4, reason: "participant" }),
      }),
    ]);
    expect(folded.revisions.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({
        revision: 2,
        confidence: 2500,
        status: "contradicted",
        evidence: "contradicts",
        episodeId: episodeIdOf(arrived?.eventId ?? "", KEEPER),
      }),
    ]);
    const contradicted = folded.revisions[0]!.payload;
    const learned = worldLearnedCognition(
      [KEEPER],
      [...history, ...folded.revisions].map(({ payload }) => payload),
      [],
      { ...DEFAULT_BELIEF_POLICY, assumedFreshness: 7500 },
    );
    expect(learned).toEqual({
      schemaVersion: 1,
      source: "learned",
      entries: [],
      assumedFreshness: 7500,
      contradicted: [
        {
          ref: `learned:${contradicted.beliefId}@2`,
          kind: "belief",
          actorId: KEEPER,
          targetObjectId: "dish",
          value: 2500,
          effectiveAt: BigInt(contradicted.simulationTime),
        },
      ],
    });
  });
});

describe("the two-step relationship path", () => {
  it("perceives with seekingFood and revises as foldWorldCognition does, each under its command", async () => {
    const { state, events } = await meals("bob");
    const fold = {
      policy: DEFAULT_RELATIONSHIP_POLICY,
      scope: SCOPE,
      history: [],
      // Two decay intervals after the second meal.
      decayUntil: Number(state.simulationTime) + 2000 + 2 * 604800000,
      decayCommandId: "command-clock",
    };
    const folded = foldWorldCognition(
      state,
      events,
      PERCEPTION,
      beliefs(DEFAULT_BELIEF_POLICY),
      fold,
    );
    // The keeper sees bob eat the dish it is seeking: harm drains trust and forms fear, then fear decays.
    const summary = folded.relationships.map(({ commandId, draft }) => [
      commandId,
      (draft.payload as { type: string }).type,
      (draft.payload as { magnitude: number }).magnitude,
    ]);
    expect(summary).toEqual([
      ["command-meal-1", "trust", 2500],
      ["command-meal-1", "fear", 1500],
      ["command-meal-2", "trust", 0],
      ["command-meal-2", "fear", 3000],
      ["command-clock", "fear", 2500],
      ["command-clock", "fear", 2000],
    ]);

    const perceived = perceiveWorldCognition(state, events, PERCEPTION, { seekingFood: true });
    expect(perceived.perceptions.some(({ seekingFood }) => seekingFood === "dish")).toBe(true);
    expect(reviseWorldRelationships(perceived.perceptions, fold)).toEqual(folded.relationships);
    // Perceived without it, no harm could be read: refused rather than silently none.
    const bare = perceiveWorldCognition(state, events, PERCEPTION).perceptions;
    expect(bare.some(({ seekingFood }) => seekingFood !== undefined)).toBe(false);
    expect(() => reviseWorldRelationships(bare, fold)).toThrow("seekingFood");
  });
});

describe("worldLearnedCognition", () => {
  it("merges every actor's entries, sorted by ref", () => {
    const episode = (id: string, owner: string, other: string): EpisodeRecordedPayload => ({
      episodeId: id,
      provenance: {
        ownerActorId: owner,
        sources: [{ kind: "event", id: `event:${id}`, revision: 1 }],
        acquisition: "direct-perception",
        epistemic: "direct",
        policyVersion: "clockgrove-salience@2",
        modelVersion: "none",
      },
      label: "direct",
      perceptionIds: [`perception:${id}`],
      sourceEventId: `event:${id}`,
      sourceEventType: "resource.consumed",
      salience: { policyVersion: "clockgrove-salience@2", score: 5, threshold: 4, reason: "x" },
      simulationTime: 1000,
      place: { spaceId: "zone", regionIds: [] },
      participants: [owner, other],
    });
    const cognition = worldLearnedCognition(
      ["b-actor", "a-actor"],
      [],
      [episode("episode:c", "a-actor", "dish"), episode("episode:a", "b-actor", "bowl")],
      DEFAULT_BELIEF_POLICY,
    );
    expect(cognition).toEqual({
      schemaVersion: 1,
      source: "learned",
      assumedFreshness: 10000,
      contradicted: [],
      entries: [
        {
          ref: "learned:episode:a",
          kind: "memory",
          actorId: "b-actor",
          targetObjectId: "bowl",
          value: 0,
          effectiveAt: 1000n,
        },
        {
          ref: "learned:episode:c",
          kind: "memory",
          actorId: "a-actor",
          targetObjectId: "dish",
          value: 0,
          effectiveAt: 1000n,
        },
      ],
    });
  });
});
