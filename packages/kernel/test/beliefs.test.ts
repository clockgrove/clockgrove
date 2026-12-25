// test-tier: 0
// test-seconds: 0
// test-claim: A belief forms from supporting evidence, ignores a repeated episode and is marked
//   contradicted when it fails

import {
  type BeliefRevisedPayload,
  decodeBeliefRevised,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  type BeliefHistoryRevision,
  type BeliefPolicy,
  beliefIdOf,
  beliefPolicyOf,
  beliefRevisionId,
  decodeBeliefPolicy,
  episodeEvidence,
  learnedCognition,
  DEFAULT_BELIEF_POLICY as POLICY,
  DEFAULT_BELIEF_POLICY_RESOURCE as RESOURCE,
  reviseBelief,
} from "../src/index.js";

// Issue 485: the pure belief update policy turns direct episodes into belief revisions.

const KEEPER = "keeper";
const SCOPE = { worldId: "world-a", timelineId: "timeline-main" };
const SALIENCE = {
  policyVersion: "clockgrove-salience@2",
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
    policyVersion: "clockgrove-salience@2",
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

const onMain = (payload: BeliefRevisedPayload): BeliefHistoryRevision => ({
  timelineId: SCOPE.timelineId,
  payload,
});

function fold(
  history: BeliefHistoryRevision[],
  ep: EpisodeRecordedPayload,
  left: number,
  policy: BeliefPolicy = POLICY,
  scope = SCOPE,
) {
  const evidence = episodeEvidence(ep, KEEPER, holder(left))!;
  const draft = reviseBelief(history, ep, KEEPER, evidence, policy, scope);
  return (
    draft && {
      ...decodeBeliefRevised(draft.payload),
      eventId: draft.eventId as string,
    }
  );
}

// The IDs below are SHA-256 digests of the canonical `[worldId, actorId, proposition]` and
// `[beliefId, timelineId, revision]`, pinned as literals.
const BELIEF_A = "belief:7f0f856ed06207a66410fceb3d9d61f5dad74135fa7ae39111a4d57ae680c179";
const REVISION_A1 =
  "belief-revision:5f80b11040c25cecc3ddbe8a9b6af1a849f495ea4414ba5b9b855db397b1b3d5";
const REVISION_A2 =
  "belief-revision:9196546db78ee13d61bbd5732571ccd2bd8bfb9d5752da616036aea52cedaa64";

describe("belief update policy", () => {
  const first = episode("episode:a", 1000);
  const emptied = episode("episode:b", 2000);
  const first2 = episode("episode:c", 3000);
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
    expect(rev1.beliefId).toBe(BELIEF_A);
    expect(eventId).toBe(REVISION_A1);
  });

  it("ignores a second fold of the same episode", () => {
    expect(fold([onMain(rev1)], first, 2)).toBeUndefined();
  });

  it("marks a once-seen belief contradicted, leaving revision 1 as it was", () => {
    expect(fold([onMain(rev1)], emptied, 0)).toMatchObject({
      beliefId: rev1.beliefId,
      confidence: 2500,
      status: "contradicted",
      revision: 2,
      previousRevisionId: REVISION_A1,
      episodeId: "episode:b",
      evidence: "contradicts",
      eventId: REVISION_A2,
    });
    expect(rev1).toMatchObject({
      confidence: 7500,
      status: "active",
      revision: 1,
    });
  });

  it("scopes belief IDs by world and revision IDs by timeline", () => {
    const proposition = { subject: "dish", relation: "relieves-hunger", object: KEEPER } as const;
    // Two worlds in one tenant built from the same pack: same actor and proposition.
    const otherWorld = fold([], first, 2, POLICY, { ...SCOPE, worldId: "world-b" })!;
    expect(beliefIdOf("world-a", KEEPER, proposition)).toBe(BELIEF_A);
    expect(otherWorld.beliefId).not.toBe(BELIEF_A);
    expect(otherWorld.eventId).not.toBe(REVISION_A1);
    // Two timelines of one world: the same belief, different revision event IDs.
    const branch = fold([], first, 2, POLICY, { ...SCOPE, timelineId: "timeline-branch" })!;
    expect(branch.beliefId).toBe(BELIEF_A);
    expect(branch.eventId).not.toBe(REVISION_A1);
    expect(branch.eventId).toBe(beliefRevisionId(BELIEF_A, "timeline-branch", 1));
    // A revision folded on the branch is refused as history on the main timeline.
    const branchRev2 = { ...rev1, revision: 2, previousRevisionId: branch.eventId };
    expect(() => fold([onMain(rev1), onMain(branchRev2)], emptied, 0)).toThrow(RangeError);
  });

  it("links a revision to the event ID of the revision before it, on whichever timeline it was written", () => {
    // A one-revision history written on another timeline: revision 2 links to that row's event ID.
    const { eventId: branchRev1Id, ...branchRev1 } = fold([], first, 2, POLICY, {
      ...SCOPE,
      timelineId: "timeline-branch",
    })!;
    const onBranch = { timelineId: "timeline-branch", payload: branchRev1 };
    const linked = fold([onBranch], emptied, 0)!;
    expect(linked.previousRevisionId).toBe(branchRev1Id);
    expect(linked.previousRevisionId).toBe(beliefRevisionId(BELIEF_A, "timeline-branch", 1));
    expect(linked.eventId).toBe(REVISION_A2);
    // A branch inheriting two revisions from its parent folds revision 3 on its own timeline.
    const { eventId: _, ...rev2 } = fold([onMain(rev1)], emptied, 0)!;
    const branchScope = { ...SCOPE, timelineId: "timeline-branch" };
    const rev3 = fold([onMain(rev1), onMain(rev2)], first2, 2, POLICY, branchScope)!;
    expect(rev3).toMatchObject({ revision: 3, previousRevisionId: REVISION_A2 });
    expect(rev3.eventId).toBe(beliefRevisionId(BELIEF_A, "timeline-branch", 3));
    // A history whose link names another timeline's row is refused.
    expect(() => fold([onBranch, onMain(rev2)], first2, 2)).toThrow(RangeError);
  });

  it("revises the same from the latest revision alone as from the whole history", () => {
    const { eventId: _, ...rev2 } = fold([onMain(rev1)], emptied, 0)!;
    const whole = fold([onMain(rev1), onMain(rev2)], first2, 2)!;
    expect(fold([onMain(rev2)], first2, 2)).toEqual(whole);
    expect(whole).toMatchObject({ revision: 3, previousRevisionId: REVISION_A2 });
    // A gap, or a revision 1 that links to another, is refused.
    const rev3 = { ...rev2, revision: 3, previousRevisionId: REVISION_A2 };
    expect(() => fold([onMain(rev1), onMain(rev3)], first2, 2)).toThrow(RangeError);
    expect(() => fold([onMain({ ...rev1, previousRevisionId: REVISION_A2 })], first2, 2)).toThrow(
      RangeError,
    );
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
    const { eventId: _, ...rev2 } = fold([onMain(rev1)], emptied, 0)!;
    expect(learnedCognition(KEEPER, [rev1, rev2], [], POLICY).entries).toEqual([]);
  });

  it("refuses two revisions of one belief with the same number, rows of two timelines mixed", () => {
    const { eventId: _, ...branchRev1 } = fold([], first, 2, POLICY, {
      ...SCOPE,
      timelineId: "timeline-branch",
    })!;
    expect(() => learnedCognition(KEEPER, [rev1, branchRev1], [], POLICY)).toThrow(RangeError);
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
