import { expect, it } from "vitest";

import {
  BELIEF_REVISED_SCHEMA_VERSION,
  cognitiveEventProblem,
  cognitiveEventSchemaVersion,
  decodeBeliefRevised,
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
