// test-tier: 0
// test-seconds: 0
// test-claim: A consolidation job's proposals follow byte-stably from its frozen manifest and
//   recorded decisions; an uncited source is refused

import {
  type BeliefRevisedPayload,
  type ConsolidationDecision,
  ConsolidationRefusal,
  DEFAULT_CONSOLIDATION_POLICY_RESOURCE,
  decodeBeliefRevised,
  decodeConsolidationPolicy,
  decodeConsolidationRecorded,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  beliefIdOf,
  beliefRevisionId,
  checkConsolidationProposals,
  consolidationCandidates,
  consolidationDrafts,
  consolidationJobId,
  consolidationProposals,
  consolidationProposalsHash,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  freezeConsolidationManifest,
  learnedCognition,
} from "../src/index.js";

// Issue 551: a job's proposals follow from its frozen manifest and recorded decisions alone.

const [WORLD, TIMELINE, ACTOR, WELL] = ["world-a", "timeline-main", "keeper", "well"];
const PROPOSITION = { subject: WELL, relation: "relieves-thirst", object: ACTOR } as const;
const BELIEF_ID = beliefIdOf(WORLD, ACTOR, PROPOSITION);
const BELIEF_EVENT = beliefRevisionId(BELIEF_ID, TIMELINE, 1);
const provenance = (id: string) => ({
  ...{ ownerActorId: ACTOR, sources: [{ kind: "event" as const, id, revision: 1 }] },
  ...{ acquisition: "direct-perception" as const, epistemic: "direct" as const },
  ...{ policyVersion: "p@1", modelVersion: "none" },
});
const belief: BeliefRevisedPayload = {
  ...{ beliefId: BELIEF_ID, provenance: provenance("drink-1"), proposition: PROPOSITION },
  ...{ confidence: 7500, status: "active", revision: 1, previousRevisionId: null },
  ...{ episodeId: "episode-1", evidence: "supports", simulationTime: 100 },
};
const episode = (episodeId: string, simulationTime: number): EpisodeRecordedPayload => ({
  ...{ episodeId, provenance: provenance(`event-${episodeId}`), label: "direct" },
  ...{ perceptionIds: [], sourceEventId: `event-${episodeId}` },
  sourceEventType: "resource.consumed",
  salience: { policyVersion: "s@1", score: 5, threshold: 4, reason: "x" },
  ...{ simulationTime, place: { spaceId: "yard", regionIds: [] }, participants: [ACTOR, WELL] },
});
const item = (kind: "belief" | "episode", id: string, eventId: string, at: number) => ({
  ...{ kind, id, eventId, revision: 1 },
  ...{ payloadHash: `sha256:${"0".repeat(64)}`, simulationTime: at },
});
const { manifest, manifestHash } = freezeConsolidationManifest(
  {
    ...{ consolidationId: consolidationJobId(WORLD, TIMELINE, ACTOR, 0), slot: 0 },
    ...{ worldId: WORLD, timelineId: TIMELINE, actorId: ACTOR, policyVersion: "c@1" },
    ...{ beliefPolicyVersion: DEFAULT_BELIEF_POLICY.policyVersion, modelVersion: "alias" },
  },
  [item("belief", BELIEF_ID, BELIEF_EVENT, 100)].concat(
    [1, 2, 3].map((n) => item("episode", `episode-${n}`, `event-e${n}`, n * 100)),
  ),
  512,
);
const payloads = new Map<string, BeliefRevisedPayload | EpisodeRecordedPayload>([
  [BELIEF_EVENT, belief],
  ...[1, 2, 3].map((n) => [`event-e${n}`, episode(`episode-${n}`, n * 100)] as const),
]);
const decision = (episodeId: string, label: ConsolidationDecision["label"]) =>
  ({ beliefId: BELIEF_ID, episodeId, label, model: "m-1" }) as ConsolidationDecision;

describe("consolidation", () => {
  it("asks about newer episodes, chains revisions and commits them with their record", () => {
    expect(manifest.items.map(({ id }) => id).slice(0, 2)).toEqual(["episode-3", "episode-2"]);
    expect(
      consolidationCandidates(manifest, payloads, 16).map(({ episodeId }) => episodeId),
    ).toEqual(["episode-3", "episode-2"]);
    const input = {
      manifest,
      payloads,
      decisions: [decision("episode-3", "contradicts"), decision("episode-2", "contradicts")],
      beliefPolicy: DEFAULT_BELIEF_POLICY,
      simulationTime: 400,
    };
    const proposals = consolidationProposals(input);
    expect(
      proposals.map(({ payload }) => [payload.revision, payload.confidence, payload.status]),
    ).toEqual([
      [2, 2500, "contradicted"],
      [3, 0, "contradicted"],
    ]);
    expect(proposals[1]?.payload.previousRevisionId).toBe(proposals[0]?.eventId);
    expect(consolidationProposalsHash(consolidationProposals(input))).toBe(
      consolidationProposalsHash(proposals),
    );
    const drafts = consolidationDrafts(manifest, manifestHash, proposals, 400, "m-1");
    expect(drafts.map(({ type }) => type)).toEqual([
      "BeliefRevised",
      "BeliefRevised",
      "ConsolidationRecorded",
    ]);
    expect(decodeConsolidationRecorded(drafts[2]?.payload).committedEventIds).toEqual(
      proposals.map(({ eventId }) => eventId).sort(),
    );
  });

  it("says when the evidence it judged was learned, except for a job frozen before it did", () => {
    const placed = (relation: "shelters" | "is-at") => ({
      ...belief,
      proposition: { ...PROPOSITION, relation },
    });
    const judged = (relation: "shelters" | "is-at", label: "supports" | "contradicts", kept = {}) =>
      consolidationProposals({
        manifest: {
          ...manifest,
          maintenance: { policy: DEFAULT_CONSOLIDATION_POLICY, sources: [], ...kept },
        },
        payloads: new Map([...payloads, [BELIEF_EVENT, placed(relation)]]),
        decisions: [decision("episode-3", label), decision("episode-2", label)],
        beliefPolicy: DEFAULT_BELIEF_POLICY,
        simulationTime: 400,
      }).map(({ payload }) => decodeBeliefRevised(payload).lastEvidence?.simulationTime);
    const kept = { keepsEvidence: true };
    expect(judged("shelters", "contradicts", kept)).toEqual([300, 300]);
    expect(judged("is-at", "supports", kept)).toEqual([300, 300]);
    // What speaks against a place shows no other: the belief is as old as it was.
    expect(judged("is-at", "contradicts", kept)).toEqual([100, 100]);
    expect(judged("is-at", "supports")).toEqual([undefined, undefined]);
  });

  it("refuses a proposal citing a source outside the manifest", () => {
    const [proposal] = consolidationProposals({
      manifest,
      payloads,
      decisions: [decision("episode-3", "supports")],
      beliefPolicy: DEFAULT_BELIEF_POLICY,
      simulationTime: 400,
    });
    if (proposal === undefined) throw new Error("expected a proposal");
    expect(() =>
      checkConsolidationProposals(manifest, [
        { ...proposal, cites: [BELIEF_EVENT, "event-elsewhere"] },
      ]),
    ).toThrow(ConsolidationRefusal);
  });
});

it("declares and validates the simulation-time forgetting policy", () => {
  const resource = DEFAULT_CONSOLIDATION_POLICY_RESOURCE;
  const policy = decodeConsolidationPolicy(resource, "p@1");
  expect([
    policy.decayIntervalMs,
    policy.decayAmount,
    policy.accessibilityHorizonMs,
    policy.salienceFloor,
    policy.revisionLimit,
  ]).toEqual([86400000, 1000, 604800000, 5, 16]);
  for (const [key, value] of [
    ["decayIntervalMs", 0],
    ["decayAmount", 10001],
    ["accessibilityHorizonMs", -1],
    ["salienceFloor", 1.5],
    ["revisionLimit", 0],
    ["dailyBudgetMicrousd", -1],
  ] as const) {
    expect(() => decodeConsolidationPolicy({ ...resource, [key]: value }, "p@1")).toThrow();
    const missing: Record<string, unknown> = { ...resource };
    delete missing[key];
    expect(() => decodeConsolidationPolicy(missing, "p@1")).toThrow();
  }
});

it("maintenance decays quiet belief evidence and fades routine episodes without changing sources", async () => {
  const { consolidationMaintenanceDrafts, DEFAULT_CONSOLIDATION_POLICY } = await import(
    "../src/index.js"
  );
  const quiet = { ...episode("old", 100), salience: { ...episode("old", 100).salience, score: 4 } };
  const input = {
    consolidationId: manifest.consolidationId,
    timelineId: TIMELINE,
    actorId: ACTOR,
    simulationTime: DEFAULT_CONSOLIDATION_POLICY.accessibilityHorizonMs + 101,
    policy: DEFAULT_CONSOLIDATION_POLICY,
    revisions: [{ eventId: BELIEF_EVENT, payload: belief }],
    episodes: [{ eventId: "old-event", payload: quiet }],
    inaccessibleEpisodeIds: [],
  };
  const before = JSON.stringify(input);
  const drafts = consolidationMaintenanceDrafts(input);
  expect(
    drafts.map(({ type, payload }) => [type, payload.confidence ?? payload.accessibility]),
  ).toEqual([
    ["BeliefRevised", 6500],
    ["EpisodeAccessibilityChanged", "inaccessible"],
  ]);
  expect(JSON.stringify(input)).toBe(before);
  expect(consolidationMaintenanceDrafts(input)).toEqual(drafts);
  expect(
    consolidationMaintenanceDrafts({ ...input, policy: { ...input.policy, consolidation: false } }),
  ).toEqual([]);
  const revisions = Array.from({ length: 17 }, (_, index) => ({
    eventId: beliefRevisionId(BELIEF_ID, TIMELINE, index + 1),
    payload: {
      ...belief,
      revision: index + 1,
      previousRevisionId: index === 0 ? null : beliefRevisionId(BELIEF_ID, TIMELINE, index),
      confidence: 7500 + index,
      simulationTime: 100 + index,
    },
  }));
  const atLimit = revisions.slice(0, input.policy.revisionLimit);
  const last = atLimit.length - 1;
  const evidence = atLimit.map((item, index) =>
    index === last
      ? {
          ...item,
          payload: {
            ...item.payload,
            status: "contradicted" as const,
            evidence: "contradicts" as const,
            confidence: 2000,
          },
        }
      : item,
  );
  const maintenance = consolidationMaintenanceDrafts({
    ...input,
    revisions: evidence,
    episodes: [],
  }).map((draft) => decodeBeliefRevised(draft.payload));
  expect(
    maintenance.map(({ revision, status, confidence, revisionSummary }) => [
      revision,
      status,
      confidence,
      revisionSummary?.count,
    ]),
  ).toEqual([
    [17, "weakened", 1000, undefined],
    [18, "consolidated", 1000, 17],
  ]);
  for (const head of maintenance) {
    const decision = learnedCognition(ACTOR, [head], [], DEFAULT_BELIEF_POLICY);
    expect(decision.entries).toEqual([]);
    expect(decision.contradicted?.map(({ value }) => value)).toEqual([1000]);
  }
  const summary = consolidationMaintenanceDrafts({
    ...input,
    simulationTime: 200,
    revisions,
    episodes: [],
  });
  expect(
    summary.map(({ payload }) => [payload.status, payload.confidence, payload.revisionSummary]),
  ).toEqual([
    [
      "consolidated",
      7516,
      {
        count: 17,
        firstRevisionId: BELIEF_EVENT,
        lastRevisionId: revisions[16]?.eventId,
        netConfidenceChange: 16,
        revisionIds: revisions.map(({ eventId }) => eventId),
      },
    ],
  ]);
});
