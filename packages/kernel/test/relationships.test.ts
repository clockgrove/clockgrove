// test-tier: 0
// test-seconds: 0
// test-claim: Relationship revisions build familiarity from presence up to a cap, and policy
//   breaches are refused at their path

import {
  COGNITIVE_PRIVACY_CLASS,
  type CognitiveEventDraft,
  decodeRelationshipRevised,
  type PerceptionRecordedPayload,
  type RelationshipRevisedPayload,
  type RelationshipType,
} from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_RELATIONSHIP_POLICY as DEFAULT,
  decayRelationship,
  decodeRelationshipPolicy,
  type PerceivedCognition,
  DEFAULT_RELATIONSHIP_POLICY_RESOURCE as RESOURCE,
  type RelationshipEvidenceInput,
  type RelationshipHistoryRevision,
  type RelationshipPolicy,
  relationshipEvidence,
  relationshipIdOf,
  relationshipPolicyOf,
  relationshipRevisionId,
  reviseRelationship,
  reviseWorldRelationships,
} from "../src/index.js";

// Issue 541: an actor's own perceptions revise its subjective, one-way relationships.

const SCOPE = { worldId: "world-a", timelineId: "timeline-main" };
const WEEK = 604800000;
const PROVENANCE = { acquisition: "direct-perception", epistemic: "direct", policyVersion: "v@1" };
const perception = (id: string, type: string, time: number) =>
  ({
    perceptionId: `perception:${id}`,
    provenance: {
      ...{ ownerActorId: "alice", sources: [{ kind: "event", id: `event:${id}`, revision: 3 }] },
      ...{ ...PROVENANCE, modelVersion: "none" },
    },
    ...{ sourceEventId: `event:${id}`, sourceEventType: type, sourceRevision: 3 },
    ...{ reasonCode: "in-range", detailLevel: "full", modality: "sight", resolverVersion: "r@1" },
    perceived: { simulationTime: time, spaceId: "zone", regionIds: [], actorId: "bob" },
  }) as unknown as PerceptionRecordedPayload;
const harmOf = (id: string, time: number, target: string) => {
  const payload = perception(id, "resource.consumed", time);
  return { ...payload, perceived: { ...payload.perceived!, targetId: target } };
};
const seen = (
  payload: PerceptionRecordedPayload,
  seekingFood: string | null = null,
): PerceivedCognition => ({
  commandId: "command-1",
  draft: {
    ...{ schemaVersion: 2, eventId: payload.perceptionId as never, type: "PerceptionRecorded" },
    ...{ actorId: "alice", simulationTime: 0n, privacyClass: COGNITIVE_PRIVACY_CLASS },
    ...{ payloadHash: "sha256:fixture", payload: payload as never },
  },
  seekingFood,
});
// Every revision a test reads passes the contract's decoder.
const body = (draft: CognitiveEventDraft) => {
  expect(decodeRelationshipRevised(draft.payload)).toEqual(draft.payload);
  return draft.payload as unknown as RelationshipRevisedPayload;
};
const row = (d: CognitiveEventDraft) => ({ timelineId: "timeline-main", payload: body(d) });
const presence = (id: string, time: number) =>
  relationshipEvidence(perception(id, "movement.completed", time), null)!;
type History = RelationshipHistoryRevision[];
const revise = (h: History, e: RelationshipEvidenceInput, t: RelationshipType, p = DEFAULT) =>
  reviseRelationship(h, e, t, p, SCOPE);
const fold = (policy = DEFAULT, decayUntil = 3000) => ({
  policy,
  scope: SCOPE,
  history: [],
  decayUntil,
  decayCommandId: "command-clock",
});
// SHA-256 digests of the canonical `[worldId, fromActorId, toActorId, type]` for
// `["world-a", "alice", "bob", "familiarity"]` and of `[relationshipId, "timeline-main", 1]`,
// pinned as literals.
const ALICE_BOB_FAMILIARITY =
  "relationship:0305af39e0f1778ca99df7204b21547bd75c6c72e4060323f52fa9fbb6b364bc";
const ALICE_BOB_FAMILIARITY_1 =
  "relationship-revision:12066be1ef13861438cdb2ac03814fa794210cdd56b672dd5bfc04cfb003a262";
const off: RelationshipPolicy = { ...DEFAULT, relationships: false };

describe("relationship policy", () => {
  it("refuses breaches at their path; no installed policy gives the default", () => {
    const refuse = (value: object, path: string) =>
      expect(() => decodeRelationshipPolicy({ ...RESOURCE, ...value }, "p@1")).toThrow(`${path}:`);
    refuse({ decayIntervalMs: 0 }, "policy.decayIntervalMs");
    const trust = { cap: 10001, decay: 0 };
    refuse({ types: { ...RESOURCE.types, trust } }, "policy.types.trust.cap");
    refuse({ evidence: { ...RESOURCE.evidence, harm: {} } }, "policy.evidence.harm.trust");
    refuse({ optOutActors: ["b", "a"] }, "policy.optOutActors[1]");
    refuse({ extra: 1 }, "policy.extra");
    expect(relationshipPolicyOf([])).toBe(DEFAULT);
  });
});

describe("reviseRelationship", () => {
  it("builds familiarity from presence, up to the cap, chaining each revision", () => {
    const draft = revise([], presence("p1", 1000), "familiarity")!;
    expect(draft.eventId).toBe(ALICE_BOB_FAMILIARITY_1);
    const first = row(draft);
    expect(first.payload).toMatchObject({
      relationshipId: ALICE_BOB_FAMILIARITY,
      magnitude: 500,
      revision: 1,
      previousRevisionId: null,
    });
    expect(body(revise([first], presence("p2", 2000), "familiarity")!)).toMatchObject({
      magnitude: 1000,
      revision: 2,
      previousRevisionId: ALICE_BOB_FAMILIARITY_1,
      evidence: { kind: "presence", perceptionId: "perception:p2", sourceEventId: "event:p2" },
    });
    expect(revise([first], presence("p1", 1000), "familiarity")).toBe(undefined);
    // Swapped actors or another timeline give other IDs.
    expect(relationshipIdOf("world-a", "bob", "alice", "familiarity")).not.toBe(
      ALICE_BOB_FAMILIARITY,
    );
    expect(relationshipRevisionId(ALICE_BOB_FAMILIARITY, "timeline-b", 1)).not.toBe(
      ALICE_BOB_FAMILIARITY_1,
    );

    const familiarity = { cap: 1200, decay: 250 };
    const capped = decodeRelationshipPolicy(
      { ...RESOURCE, types: { ...RESOURCE.types, familiarity } },
      "capped@1",
    );
    const chain: History = [];
    for (const [index, expected] of [500, 1000, 1200, 1200].entries()) {
      chain.push(row(revise(chain, presence(`c${index}`, index * 1000), "familiarity", capped)!));
      expect(chain[index]?.payload).toMatchObject({ magnitude: expected, revision: index + 1 });
    }
  });

  it("gives nothing when relationships are off or the owner opted out", () => {
    const optedOut = { ...DEFAULT, optOutActors: ["alice"] };
    expect(revise([], presence("p1", 0), "familiarity", off)).toBe(undefined);
    expect(revise([], presence("p1", 0), "familiarity", optedOut)).toBe(undefined);
    const history = [row(revise([], presence("p1", 0), "familiarity")!)];
    expect(decayRelationship(history, 3 * WEEK, optedOut, SCOPE)).toEqual([]);
  });
});

describe("evidence already folded", () => {
  it("is a no-op when only the latest revision, a decay, is passed, and needs history back to its time", () => {
    const first = row(revise([], presence("p1", 1000), "familiarity")!);
    const decayed = decayRelationship([first], 1000 + 2 * WEEK, DEFAULT, SCOPE).map(row);
    const latest = decayed.at(-1)!;
    expect(latest.payload).toMatchObject({
      cause: "decay",
      revision: 3,
      simulationTime: 1209601000,
    });
    // p1, or any evidence older than the latest revision, makes no revision 4.
    expect(revise([latest], presence("p1", 1000), "familiarity")).toBe(undefined);
    expect(revise([latest], presence("p9", 5000), "familiarity")).toBe(undefined);
    // At the latest revision's time, a history that starts there cannot show what it cites.
    expect(() => revise([latest], presence("p9", 1209601000), "familiarity")).toThrow("reach back");
    expect(
      body(revise([decayed[0]!, latest], presence("p9", 1209601000), "familiarity")!),
    ).toMatchObject({ revision: 4, magnitude: 500 });
  });
});

describe("decayRelationship", () => {
  it("removes one decay step per interval of simulation time, keeping reinforcedAt", () => {
    const harm = relationshipEvidence(harmOf("h1", 1000, "dish"), "dish")!;
    const history = [row(revise([], harm, "fear")!)];
    expect(history[0]?.payload.magnitude).toBe(1500);
    const decayed = decayRelationship(history, 1000 + 2.5 * WEEK, DEFAULT, SCOPE).map(body);
    const decay = { cause: "decay", evidence: null, reinforcedAt: 1000 };
    expect(decayed).toMatchObject([
      { ...decay, magnitude: 1000, revision: 2, simulationTime: 604801000 },
      { ...decay, magnitude: 500, revision: 3, simulationTime: 1209601000 },
    ]);
    expect(decayed[0]?.provenance).toMatchObject({ acquisition: "consolidation" });
    expect(decayRelationship([], 10 * WEEK, DEFAULT, SCOPE)).toEqual([]);
  });
});

describe("reviseWorldRelationships", () => {
  it("weakens trust and forms fear on harm, one way only, the same every run", () => {
    const input = [
      seen(perception("p1", "movement.completed", 1000)),
      seen(harmOf("h1", 2000, "dish"), "dish"),
      seen(harmOf("h2", 3000, "bowl"), "dish"),
    ];
    const recorded = reviseWorldRelationships(input, fold());
    expect(recorded.every(({ commandId }) => commandId === "command-1")).toBe(true);
    const drafts = recorded.map(({ draft }) => draft);
    const summary = drafts
      .map(body)
      .map(({ type, magnitude: at, revision, evidence }) => [type, at, revision, evidence?.kind]);
    expect(summary).toEqual([
      ["trust", 5100, 1, "presence"],
      ["familiarity", 500, 1, "presence"],
      ["trust", 2600, 2, "harm"],
      ["fear", 1500, 1, "harm"],
    ]);
    expect(body(drafts[2]!).evidence?.perceptionId).toBe("perception:h1");
    expect(drafts.every(({ actorId }) => actorId === "alice")).toBe(true);
    const reverse = relationshipIdOf("world-a", "bob", "alice", "familiarity");
    expect(drafts.some(({ payload }) => payload.relationshipId === reverse)).toBe(false);
    expect(reviseWorldRelationships(input, fold())).toEqual(recorded);

    // First harm adjusts stranger trust and forms fear.
    const harmOnly = reviseWorldRelationships([input[1]!], fold(DEFAULT, 2000)).map(({ draft }) =>
      body(draft),
    );
    expect(harmOnly.map(({ type, magnitude }) => [type, magnitude])).toEqual([
      ["trust", 2500],
      ["fear", 1500],
    ]);
    expect(reviseWorldRelationships(input, fold(off))).toEqual([]);
  });
});
