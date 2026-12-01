import {
  type BeliefRevisedPayload,
  decodeBeliefRevised,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  type BeliefPolicy,
  beliefPolicyOf,
  decodeBeliefPolicy,
  episodeEvidence,
  learnedCognition,
  DEFAULT_BELIEF_POLICY as POLICY,
  DEFAULT_BELIEF_POLICY_RESOURCE as RESOURCE,
  reviseBelief,
} from "../src/index.js";

// Issue 485: the pure belief update policy turns direct episodes into belief revisions.

const KEEPER = "keeper";
const SALIENCE = {
  policyVersion: "clockgrove-salience@1",
  score: 5,
  threshold: 4,
  reason: "x",
};
const episode = (id: string, time: number): EpisodeRecordedPayload => ({
  episodeId: id,
  provenance: {
    ownerActorId: KEEPER,
    sources: [
      { kind: "perception", id: `perception:${id}`, revision: time },
      { kind: "event", id: `event:${id}`, revision: time },
    ],
    acquisition: "direct-perception",
    epistemic: "direct",
    policyVersion: "clockgrove-salience@1",
    modelVersion: "none",
  },
  label: "direct",
  perceptionIds: [`perception:${id}`],
  sourceEventId: `event:${id}`,
  sourceEventType: "resource.consumed",
  salience: SALIENCE,
  simulationTime: time,
  place: { spaceId: "house", regionIds: [] },
  participants: [KEEPER, "dish"],
});
const holder = (quantityAfter: number) => ({
  objectId: "dish",
  resourceKind: "food" as const,
  quantityAfter,
});

function fold(
  history: BeliefRevisedPayload[],
  ep: EpisodeRecordedPayload,
  left: number,
  policy: BeliefPolicy = POLICY,
) {
  const evidence = episodeEvidence(ep, KEEPER, holder(left))!;
  const draft = reviseBelief(history, ep, KEEPER, evidence, policy);
  return (
    draft && {
      ...decodeBeliefRevised(draft.payload),
      eventId: draft.eventId as string,
    }
  );
}

describe("belief update policy", () => {
  const first = episode("episode:a", 1000);
  const emptied = episode("episode:b", 2000);
  const { eventId, ...rev1 } = fold([], first, 2)!;

  it("forms revision 1 from supporting evidence, citing the episode", () => {
    expect(rev1).toMatchObject({
      proposition: {
        subject: "dish",
        relation: "relieves-hunger",
        object: KEEPER,
      },
      confidence: 7500,
      status: "active",
      revision: 1,
      previousRevisionId: null,
      episodeId: "episode:a",
      evidence: "supports",
      simulationTime: 1000,
      provenance: {
        policyVersion: "clockgrove.default-belief-policy@1",
        modelVersion: "none",
      },
    });
    expect(rev1.provenance.sources).toEqual(first.provenance.sources);
    expect(rev1.beliefId).toMatch(/^belief:[0-9a-f]{64}$/);
    expect(eventId).toBe(`${rev1.beliefId}@1`);
  });

  it("ignores a second fold of the same episode", () => {
    expect(fold([rev1], first, 2)).toBeUndefined();
  });

  it("marks a once-seen belief contradicted, leaving revision 1 as it was", () => {
    expect(fold([rev1], emptied, 0)).toMatchObject({
      beliefId: rev1.beliefId,
      confidence: 2500,
      status: "contradicted",
      revision: 2,
      previousRevisionId: `${rev1.beliefId}@1`,
      episodeId: "episode:b",
      evidence: "contradicts",
      eventId: `${rev1.beliefId}@2`,
    });
    expect(rev1).toMatchObject({
      confidence: 7500,
      status: "active",
      revision: 1,
    });
  });

  it("forms nothing from a contradiction without a belief, or for an opted-out actor or world", () => {
    expect(fold([], emptied, 0)).toBeUndefined();
    const optOut = decodeBeliefPolicy({ ...RESOURCE, optOutActors: [KEEPER] }, "p@1");
    const off = decodeBeliefPolicy({ ...RESOURCE, learning: "off" }, "p@2");
    expect(fold([], first, 2, optOut)).toBeUndefined();
    expect(fold([], first, 2, off)).toBeUndefined();
    expect(learnedCognition(KEEPER, [rev1], [first], off).entries).toEqual([]);
  });

  it("gives a decision the live belief and the episode memory, dropping a contradicted belief", () => {
    const at = { actorId: KEEPER, targetObjectId: "dish", effectiveAt: 1000n };
    expect(learnedCognition(KEEPER, [rev1], [first], POLICY).entries).toEqual([
      { ref: `learned:${rev1.beliefId}@1`, kind: "belief", value: 7500, ...at },
      { ref: "learned:episode:a", kind: "memory", value: 0, ...at },
    ]);
    const { eventId: _, ...rev2 } = fold([rev1], emptied, 0)!;
    expect(learnedCognition(KEEPER, [rev1, rev2], [], POLICY).entries).toEqual([]);
  });

  it("keeps the 64 highest-value entries an actor's record gives, then by ref", () => {
    const episodes = Array.from({ length: 70 }, (_, index) =>
      episode(`episode:${String(index).padStart(2, "0")}`, 1000 + index),
    );
    const refs = learnedCognition(KEEPER, [rev1], episodes, POLICY).entries.map(
      (entry) => entry.ref,
    );
    expect(refs).toHaveLength(64);
    expect(refs).toContain("learned:episode:00");
    expect(refs).toContain(`learned:${rev1.beliefId}@1`);
    expect(refs).toContain("learned:episode:62");
    expect(refs).not.toContain("learned:episode:63");
  });

  it("replays a journal without a recorded belief-policy version with learning off", () => {
    const off = beliefPolicyOf([], null);
    expect(off).toMatchObject({ policyVersion: "none", learning: false });
    expect(fold([], first, 2, off)).toBeUndefined();
    expect(beliefPolicyOf([], "clockgrove.default-belief-policy@1")).toBe(POLICY);
    expect(beliefPolicyOf([])).toBe(POLICY);
    expect(() => beliefPolicyOf([], "fixture.belief@1")).toThrow(
      "recordedVersion: the journal recorded fixture.belief@1, but the world's belief policy is clockgrove.default-belief-policy@1",
    );
  });
});
