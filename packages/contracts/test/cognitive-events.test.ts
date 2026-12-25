import { expect, it } from "vitest";

import {
  BELIEF_REVISED_SCHEMA_VERSION,
  cognitiveEventProblem,
  cognitiveEventSchemaVersion,
  decodeBeliefRevised,
  decodeEpisodeAccessibilityChanged,
  decodeFieldGuideShared,
  decodeFieldGuideShareRevoked,
  decodeRelationshipRevised,
} from "../src/index.js";

const provenance = {
  ownerActorId: "actor-a",
  sources: [
    { kind: "perception", id: "perception-1", revision: 3 },
    { kind: "event", id: "event-1", revision: 3 },
  ],
  acquisition: "direct-perception",
  epistemic: "direct",
  policyVersion: "clockgrove-belief@1",
  modelVersion: "none",
};
const belief = {
  beliefId: "belief:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  provenance,
  proposition: {
    subject: "object-bread",
    relation: "relieves-hunger",
    object: "actor-a",
  },
  confidence: 6000,
  status: "active",
  revision: 1,
  previousRevisionId: null,
  episodeId: "episode:def",
  evidence: "supports",
  simulationTime: 42,
};
const problem = (payload: unknown, schemaVersion = BELIEF_REVISED_SCHEMA_VERSION) =>
  cognitiveEventProblem({
    type: "BeliefRevised",
    privacyClass: "private_cognition",
    actorId: "actor-a",
    schemaVersion,
    payload,
  });

it("decodes a version-2 BeliefRevised body", () => {
  expect(cognitiveEventSchemaVersion("BeliefRevised")).toBe(2);
  const decoded = decodeBeliefRevised(belief);
  expect(decoded).toEqual(belief);
  expect(Object.isFrozen(decoded.proposition)).toBe(true);
  expect(problem(belief)).toBeUndefined();
  const second = {
    ...belief,
    revision: 2,
    previousRevisionId:
      "belief-revision:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    status: "weakened",
  };
  expect(problem(second)).toBeUndefined();
});

it("refuses a malformed version-2 BeliefRevised body", () => {
  for (const payload of [
    {
      ...belief,
      proposition: { ...belief.proposition, relation: "relieves-boredom" },
    },
    { ...belief, confidence: 10001 },
    { ...belief, revision: 2 },
    { ...belief, revision: 2, previousRevisionId: `${belief.beliefId}@1` },
    { ...belief, revision: 2, previousRevisionId: "belief-revision:abc" },
    {
      ...belief,
      previousRevisionId:
        "belief-revision:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
    { ...belief, beliefId: "abc" },
    { ...belief, beliefId: "belief:abc" },
    { ...belief, extra: true },
  ])
    expect(problem(payload)).toBe("cognitive-provenance-missing");
});

it("refuses a version-1 BeliefRevised", () => {
  expect(problem({ beliefId: "belief-1", provenance }, 1)).toBe("cognitive-schema-version");
  expect(problem(belief, 1)).toBe("cognitive-schema-version");
});

const relationship = {
  relationshipId: `relationship:${"c".repeat(64)}`,
  provenance: { ...provenance, policyVersion: "fixture.relationship@1" },
  fromActorId: "actor-a",
  toActorId: "actor-b",
  type: "familiarity",
  magnitude: 500,
  revision: 1,
  previousRevisionId: null,
  cause: "evidence",
  evidence: { kind: "presence", perceptionId: "perception-1", sourceEventId: "event-1" },
  reinforcedAt: 42,
  simulationTime: 42,
};
const relationshipProblem = (payload: unknown) =>
  cognitiveEventProblem({
    type: "RelationshipRevised",
    privacyClass: "private_cognition",
    actorId: "actor-a",
    schemaVersion: 1,
    payload,
  });

it("decodes a version-1 RelationshipRevised body, evidence and decay", () => {
  expect(cognitiveEventSchemaVersion("RelationshipRevised")).toBe(1);
  expect(decodeRelationshipRevised(relationship)).toEqual(relationship);
  expect(relationshipProblem(relationship)).toBeUndefined();
  const decay = {
    ...relationship,
    revision: 2,
    previousRevisionId: `relationship-revision:${"d".repeat(64)}`,
    cause: "decay",
    evidence: null,
    magnitude: 250,
    simulationTime: 604800042,
  };
  expect(decodeRelationshipRevised(decay)).toEqual(decay);
});

it("refuses a malformed version-1 RelationshipRevised body", () => {
  for (const breach of [
    { type: "rivalry" },
    { toActorId: "actor-a" },
    { fromActorId: "actor-b" },
    { magnitude: 10001 },
    { revision: 2 },
    { cause: "decay", evidence: null },
    { reinforcedAt: 41 },
    { evidence: { ...relationship.evidence, perceptionId: "perception-9" } },
    { relationshipId: "relationship:short" },
  ])
    expect(relationshipProblem({ ...relationship, ...breach })).toBe(
      "cognitive-provenance-missing",
    );
});

const consolidationId = `consolidation:${"c".repeat(64)}`;
const revisionIds = ["a", "b"].map((letter) => `belief-revision:${letter.repeat(64)}`);
const maintenance = {
  ...provenance,
  acquisition: "consolidation",
  epistemic: "inferred",
  sources: [consolidationId, ...revisionIds].map((id) => ({ kind: "event", id, revision: 1 })),
};
const consolidated = {
  ...belief,
  provenance: maintenance,
  consolidationId,
  status: "consolidated",
  revision: 3,
  previousRevisionId: revisionIds[1],
  revisionSummary: {
    count: 2,
    firstRevisionId: revisionIds[0],
    lastRevisionId: revisionIds[1],
    netConfidenceChange: -1000,
    revisionIds,
  },
};

it("decodes consolidated heads with an exact cited revision span and refuses malformed summaries", () => {
  expect(decodeBeliefRevised(consolidated)).toEqual(consolidated);
  const summary = consolidated.revisionSummary;
  for (const revisionSummary of [
    { ...summary, extra: true },
    { ...summary, count: 0 },
    { ...summary, count: 3 },
    { ...summary, revisionIds: [revisionIds[0], revisionIds[0]] },
    { ...summary, firstRevisionId: revisionIds[1] },
    { ...summary, lastRevisionId: revisionIds[0] },
    { ...summary, revisionIds: ["bad", revisionIds[1]] },
    { ...summary, netConfidenceChange: -10001 },
    { ...summary, netConfidenceChange: 10001 },
    { ...summary, netConfidenceChange: 0.5 },
  ])
    expect(problem({ ...consolidated, revisionSummary })).toBe("cognitive-provenance-missing");
  for (const payload of [
    { ...consolidated, status: "active" },
    { ...consolidated, revision: 2 },
    { ...consolidated, previousRevisionId: revisionIds[0] },
    { ...consolidated, consolidationId: "bad" },
    { ...consolidated, provenance },
    { ...consolidated, provenance: { ...maintenance, sources: maintenance.sources.slice(0, 2) } },
    { ...belief, status: "consolidated" },
  ])
    expect(problem(payload)).toBe("cognitive-provenance-missing");
  expect(
    problem({ ...belief, status: "weakened", consolidationId, provenance: maintenance }),
  ).toBeUndefined();
  const lastEvidence = { simulationTime: 41, revision: 7, epistemic: "hearsay" };
  expect(decodeBeliefRevised({ ...consolidated, lastEvidence })).toMatchObject({ lastEvidence });
  for (const payload of [
    { ...belief, lastEvidence },
    { ...consolidated, lastEvidence: { ...lastEvidence, revision: -1 } },
    { ...consolidated, lastEvidence: { simulationTime: 41, revision: 7 } },
  ])
    expect(problem(payload)).toBe("cognitive-provenance-missing");
});

it("decodes inaccessible episodes as separate private events with consolidation provenance", () => {
  const payload = {
    episodeId: belief.episodeId,
    accessibility: "inaccessible",
    consolidationId,
    provenance: maintenance,
    simulationTime: 42,
  };
  expect(decodeEpisodeAccessibilityChanged(payload)).toEqual(payload);
  expect(cognitiveEventSchemaVersion("EpisodeAccessibilityChanged")).toBe(1);
  const event = {
    type: "EpisodeAccessibilityChanged",
    actorId: "actor-a",
    privacyClass: "private_cognition",
    schemaVersion: 1,
    payload,
  } as const;
  expect(cognitiveEventProblem(event)).toBeUndefined();
  expect(cognitiveEventProblem({ ...event, privacyClass: "public_scene" })).toBe(
    "cognitive-privacy-class",
  );
  expect(cognitiveEventProblem({ ...event, schemaVersion: 2 })).toBe("cognitive-schema-version");
  for (const invalid of [
    { ...payload, extra: true },
    { ...payload, accessibility: "accessible" },
    { ...payload, consolidationId: "bad" },
    { ...payload, provenance },
    { ...payload, provenance: { ...maintenance, sources: maintenance.sources.slice(1) } },
    { ...payload, episodeId: "" },
    { ...payload, simulationTime: -1 },
  ])
    expect(cognitiveEventProblem({ ...event, payload: invalid })).toBe(
      "cognitive-provenance-missing",
    );
});

it("decodes private exact-version guide shares and revokes without broadening audience", () => {
  const share = {
    shareId: "share-1",
    documentId: "guide-1",
    version: 1,
    audienceActorIds: ["actor-b", "actor-c"],
    recipientActorIds: ["actor-b"],
    provenance,
  };
  const revoke = { shareId: "share-1", provenance };
  expect(decodeFieldGuideShared(share)).toEqual(share);
  expect(decodeFieldGuideShareRevoked(revoke)).toEqual(revoke);
  for (const [type, payload] of [
    ["FieldGuideShared", share],
    ["FieldGuideShareRevoked", revoke],
  ] as const) {
    const event = {
      type,
      actorId: "actor-a",
      privacyClass: "private_cognition",
      schemaVersion: 1,
      payload,
    };
    expect(cognitiveEventSchemaVersion(type)).toBe(1);
    expect(cognitiveEventProblem(event)).toBeUndefined();
    expect(cognitiveEventProblem({ ...event, actorId: "actor-b" })).toBe(
      "cognitive-provenance-missing",
    );
    expect(cognitiveEventProblem({ ...event, privacyClass: "public_scene" })).toBe(
      "cognitive-privacy-class",
    );
    expect(cognitiveEventProblem({ ...event, schemaVersion: 2 })).toBe("cognitive-schema-version");
  }
  for (const invalid of [
    { ...share, version: "latest" },
    { ...share, version: 0 },
    { ...share, version: 1.5 },
    { ...share, audienceActorIds: [] },
    { ...share, audienceActorIds: ["actor-b", "actor-b"] },
    { ...share, recipientActorIds: [] },
    { ...share, recipientActorIds: ["actor-b", "actor-b"] },
    { ...share, recipientActorIds: ["actor-d"] },
    { ...share, audienceActorIds: Array.from({ length: 65 }, (_, i) => `actor-${i}`) },
    { ...share, recipientActorIds: [""] },
    { ...share, principalId: "forged" },
  ])
    expect(() => decodeFieldGuideShared(invalid)).toThrow();
  expect(() =>
    decodeFieldGuideShareRevoked({ ...revoke, recipientActorIds: ["actor-b"] }),
  ).toThrow();
});
