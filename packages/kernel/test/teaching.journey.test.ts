import { decodeEpisodeRecorded, type SimTimeMs, type SpaceId } from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  createWorldSchedules,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_BELIEF_POLICY_RESOURCE,
  DEFAULT_RELATIONSHIP_POLICY,
  decodeBeliefPolicy,
  executeWorldKernel,
  foldWorldCognition,
  type PerceptionSourceEvent,
  reviseRelationship,
  type TellPayload,
  type WorldKernelInput,
  type WorldPerceptionPolicy,
} from "../src/index.js";
import { movementInput, mover, spatialFixture } from "./spatial.scenario.js";

const speaker = "elder";
const learner = "young";
const peer = "peer";
const claim: TellPayload = {
  schemaVersion: 1,
  recipientId: learner,
  subjectId: "porch",
  relation: "shelters",
};
const needs = {
  hunger: 0,
  wetness: 0,
  integratedAt: 0n as SimTimeMs,
  hungerRemainder: 0n,
  wetnessRemainder: 0n,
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

async function fixture(near = true) {
  const input = await spatialFixture([
    mover(speaker, [0n, 0n], { needs }),
    mover(learner, [0n, 0n], { needs, ...(near ? {} : { spaceId: "elsewhere" as SpaceId }) }),
    mover(peer, [0n, 0n], { needs }),
    mover("porch", [4000n, 0n]),
    mover("dish", [0n, 0n], { resource: { kind: "food", quantity: 2 } }),
  ]);
  return {
    ...input,
    schedules: createWorldSchedules(input.partition.state, input.pack.pack, input.ids),
  };
}

function told(base: WorldKernelInput, id: string, actor = speaker, payload = claim) {
  const input = movementInput(base, "social.tell", payload, id);
  if (input.input.kind !== "command") throw new Error("command fixture required");
  const command = {
    ...input.input.command,
    type: "social.tell" as const,
    payload,
    attribution: { ...input.input.command.attribution, effectiveActorId: actor },
  };
  return executeWorldKernel(
    {
      ...input,
      input: { kind: "command", command },
      attribution: { ...base.attribution, effectiveActorId: actor },
    },
    { mode: "test" },
  );
}

function sources(result: ReturnType<typeof told>, commandId: string): PerceptionSourceEvent[] {
  if (!result.ok) throw new Error(`Tell refused: ${JSON.stringify(result.error)}`);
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

describe("Tell through ordinary world command validation", () => {
  it("teaches attributed instruction through presence and perception without upgrading testimony", async () => {
    const base = await fixture();
    const payload = {
      ...claim,
      topic: "rain shelter",
      learningGoal: "stay dry",
      evidence: ["elder-visit"],
    };
    const teach = (input: WorldKernelInput) => {
      const command = movementInput(input, "social.teach", payload, "teach-porch");
      if (command.input.kind !== "command") throw new Error("command fixture required");
      return executeWorldKernel(
        {
          ...command,
          attribution: { ...command.attribution, effectiveActorId: speaker },
          input: {
            kind: "command",
            command: {
              ...command.input.command,
              type: "social.teach",
              payload,
              attribution: { ...command.input.command.attribution, effectiveActorId: speaker },
            },
          },
        },
        { mode: "test" },
      );
    };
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
    expect(folded.revisions[0]?.payload.confidence).toBe(3000);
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
