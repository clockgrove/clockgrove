import type { EpisodeRecordedPayload, ObjectId, SimTimeMs } from "@clockgrove/contracts";
import type { HistoricWorldEvent, WorldState } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import {
  type BeliefPolicy,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  episodeIdOf,
  foldWorldCognition,
  type PerceptionSourceEvent,
  perceiveWorldCognition,
  reviseWorldRelationships,
  type WorldPerceptionPolicy,
  worldLearnedCognition,
  worldPerceptions,
} from "../src/index.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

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
  const needs = {
    hunger: 5000,
    wetness: 0,
    integratedAt: 0n,
    hungerRemainder: 0n,
    wetnessRemainder: 0n,
  };
  const input = await spatialFixture([
    mover(
      KEEPER,
      [4000n, 0n],
      consumer === KEEPER ? {} : ({ needs, selectedAction: seeking } as never),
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
    } as HistoricWorldEvent,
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
    // The keeper sees bob eat the dish it is seeking: harm forms fear, then fear decays.
    const summary = folded.relationships.map(({ commandId, draft }) => [
      commandId,
      (draft.payload as { type: string }).type,
      (draft.payload as { magnitude: number }).magnitude,
    ]);
    expect(summary).toEqual([
      ["command-meal-1", "fear", 1500],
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
        policyVersion: "clockgrove-salience@1",
        modelVersion: "none",
      },
      label: "direct",
      perceptionIds: [`perception:${id}`],
      sourceEventId: `event:${id}`,
      sourceEventType: "resource.consumed",
      salience: { policyVersion: "clockgrove-salience@1", score: 5, threshold: 4, reason: "x" },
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
