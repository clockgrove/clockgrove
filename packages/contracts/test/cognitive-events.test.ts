import { expect, it } from "vitest";

import {
  BELIEF_REVISED_SCHEMA_VERSION,
  cognitiveEventProblem,
  cognitiveEventSchemaVersion,
  decodeBeliefRevised,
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

it("still admits a version-1 BeliefRevised with only its subject and provenance", () => {
  expect(problem({ beliefId: "belief-1", provenance }, 1)).toBeUndefined();
});
