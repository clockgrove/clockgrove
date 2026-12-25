// test-tier: 0
// test-seconds: 0.1
// test-claim: A belief about a deed holds only what sense or testimony gave, keeps its teller from
//   mouth to mouth, and moves regard by the pack's rules and the world's clock

import {
  type BeliefRevisedPayload,
  type DeedKind,
  type DeedPolicy,
  decodeBeliefRevised,
  decodeDeedPolicy,
} from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  type BeliefHistoryRevision,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  type DoneDeed,
  deedIdOf,
  hearDeed,
  type ObservedDeed,
  observeDeed,
  regardFor,
  reviseDeedBelief,
  tellOfDeed,
} from "../src/index.js";
import { validateTeachPayload, validateTellPayload } from "../src/world/telling.js";

const WEEK = 604_800_000;
const scope = { worldId: "world", timelineId: "live" };
const deedId = deedIdOf("world", "event-1");
const policyOf = (more: object = {}): DeedPolicy =>
  decodeDeedPolicy({ type: "clockgrove.deed-policy", schemaVersion: 1, ...more });
const policy = policyOf();
const theft: DoneDeed = { kind: "took", doerId: "ada", ownerId: "keeper", thingId: "jar" };

/** What `ownerActorId` makes of `done` in the hall at time 100, from one perception of it. */
const sensed = (
  done: DoneDeed,
  modality: string,
  detailLevel = "full",
  spaceId = "hall",
  ownerActorId = "smith",
) =>
  observeDeed(
    done,
    "world",
    "hall",
    {
      provenance: { ownerActorId },
      sourceEventId: "event-1",
      detailLevel,
      modality,
      perceived: { simulationTime: 100, spaceId },
    } as never,
    policy,
  );

/** One character's belief about the deed, revised by each thing it learns in turn. */
function mind(owner: string) {
  const history: BeliefHistoryRevision[] = [];
  return {
    learn(observed: ObservedDeed, at = observed.deed.since) {
      const draft = reviseDeedBelief(
        history,
        {
          episodeId: `episode:${owner}-${history.length}`,
          simulationTime: at,
          provenance: {
            sources: [{ kind: "perception", id: `perception:${history.length}`, revision: 1 }],
          },
        } as never,
        owner,
        observed,
        DEFAULT_BELIEF_POLICY,
        scope,
      );
      // Every revision is one the journal would take.
      if (draft !== undefined)
        history.push({ timelineId: "live", payload: decodeBeliefRevised(draft.payload) });
      return draft !== undefined;
    },
    get belief(): BeliefRevisedPayload {
      return history.at(-1)!.payload;
    },
  };
}

/** What `listener`, trusting `speaker` this much, hears when it is told all of `belief`. */
function hears(speaker: string, listener: string, belief: BeliefRevisedPayload, at: number) {
  const { subjectId, relation, deed } = tellOfDeed(belief, listener);
  return hearDeed(
    { speakerId: speaker, deedId: subjectId, kind: relation as DeedKind, claim: deed! },
    at,
    5000,
    7500,
    belief,
  );
}

describe("perceiving", () => {
  it("believes only what the sense could tell", () => {
    const broke: DoneDeed = { ...theft, kind: "broke" };
    const shoved: DoneDeed = { kind: "shoved", doerId: "ada", ownerId: "smith" };
    const base = { at: 100, since: 100 };
    const heard = { ...base, source: "heard" };
    const seen = { ...base, source: "seen" };
    const doer = { personId: "ada", confidence: 9000, source: "seen", since: 100 };
    const afar = { ...heard, heard: { at: "yard", distance: 1, way: "hall" } };
    expect([
      sensed(theft, "sight")?.deed,
      sensed(theft, "sight", "reduced")?.deed,
      sensed(theft, "sight", "none"),
      sensed(theft, "sight", "full", "hall", "ada"),
      sensed(theft, "sound"),
      sensed(broke, "sound")?.deed,
      sensed(broke, "sound", "full", "yard")?.deed,
      sensed(shoved, "sound")?.deed,
      sensed(shoved, "sound", "full", "hall", "keeper")?.deed,
      sensed(shoved, "sound", "full", "yard"),
    ]).toEqual([
      { ...seen, placeId: "hall", thingId: "jar", ownerId: "keeper", doer },
      { ...seen, placeId: "hall" },
      undefined,
      undefined,
      undefined,
      { ...heard, placeId: "hall" },
      afar,
      { ...heard, placeId: "hall", ownerId: "smith" },
      { ...heard, placeId: "hall" },
      undefined,
    ]);
  });
});

describe("telling", () => {
  it("passes a deed from mouth to mouth, each keeping its own teller and less sure than the last", () => {
    const [smith, porter, cook] = [mind("smith"), mind("porter"), mind("cook")];
    smith.learn(sensed(theft, "sight")!);
    porter.learn(hears("smith", "porter", smith.belief, 200));
    cook.learn(hears("porter", "cook", porter.belief, 300));
    // 5000 trust in a stranger, of 7500 at most: 3750; then of the porter's own 3750: 1875.
    expect([porter.belief, cook.belief]).toMatchObject(
      [["smith", 3750, 200] as const, ["porter", 1875, 300] as const].map(
        ([tellerId, confidence, since]) => ({
          proposition: { subject: deedId, relation: "took" },
          confidence,
          deed: {
            at: 100,
            placeId: "hall",
            thingId: "jar",
            ownerId: "keeper",
            doer: { personId: "ada", confidence, source: "told", tellerId, since },
            source: "told",
            tellerId,
            since,
          },
        }),
      ),
    );
    // Hearing it back teaches nobody anything.
    expect(smith.learn(hears("porter", "smith", porter.belief, 400))).toBe(false);
  });

  it("joins a sound surely heard to a doer doubtfully told, each with its own source", () => {
    const porter = mind("porter");
    porter.learn(sensed({ ...theft, kind: "broke" }, "sound", "full", "yard", "porter")!);
    const smith = mind("smith");
    smith.learn(sensed({ ...theft, kind: "broke" }, "sight")!);
    porter.learn(hears("smith", "porter", smith.belief, 200));
    expect(porter.belief).toMatchObject({
      revision: 2,
      confidence: 9000,
      deed: {
        placeId: "hall",
        heard: { at: "yard", distance: 1, way: "hall" },
        thingId: "jar",
        source: "heard",
        since: 100,
        doer: { personId: "ada", confidence: 3750, source: "told", tellerId: "smith", since: 200 },
      },
    });
    expect(porter.belief.deed).not.toHaveProperty("tellerId");
  });

  it("holds a trace that tells a height, until a person is known", () => {
    const smith = mind("smith");
    const height = { height: "tall", confidence: 6000, source: "trace", since: 150 } as const;
    smith.learn({
      deedId,
      kind: "forced",
      confidence: 6000,
      deed: { at: 100, placeId: "hall", thingId: "jar", doer: height, source: "trace", since: 150 },
    });
    expect(smith.belief).toMatchObject({ confidence: 6000, deed: { doer: height } });
    const told = { speakerId: "cook", deedId, kind: "forced" as const };
    const claim = { at: 100, doer: { personId: "ada" } };
    smith.learn(hearDeed({ ...told, claim }, 200, 5000, 7500, undefined));
    expect(smith.belief).toMatchObject({
      confidence: 6000,
      deed: { source: "trace", doer: { personId: "ada", confidence: 3750, tellerId: "cook" } },
    });
  });

  it("refuses a telling that is no deed, and a lesson about one", () => {
    const tell = {
      schemaVersion: 1,
      recipientId: "porter",
      subjectId: deedId,
      relation: "took",
      deed: { at: 100, doer: { personId: "ada" } },
    };
    expect(() => validateTellPayload(tell)).not.toThrow();
    const { deed, ...silent } = tell;
    for (const [bad, path] of [
      [{ ...tell, subjectId: "jar" }, "payload.subjectId"],
      [silent, "payload.deed"],
      [{ ...tell, deed: { ...deed, confidence: 9000 } }, "payload.deed"],
      [{ ...tell, deed: { at: 100, doer: {} } }, "payload.deed"],
      [{ ...tell, relation: "shelters" }, "payload.deed"],
    ] as const)
      expect(() => validateTellPayload(bad), JSON.stringify(bad)).toThrow(
        expect.objectContaining({ refusal: expect.objectContaining({ path }) }),
      );
    const lesson = { ...silent, topic: "thieves", learningGoal: "beware", evidence: [] };
    expect(() => validateTeachPayload(lesson)).toThrow(
      expect.objectContaining({
        refusal: expect.objectContaining({ path: "payload.relation" }),
      }),
    );
  });
});

describe("regard", () => {
  const believing = (kind: DeedKind, confidence = 9000): BeliefRevisedPayload => {
    const smith = mind("smith");
    const observed = sensed({ ...theft, kind }, "sight")!;
    const doer = { ...observed.deed.doer!, confidence };
    smith.learn({ ...observed, confidence, deed: { ...observed.deed, doer } });
    return smith.belief;
  };
  const regard = (beliefs: BeliefRevisedPayload[], at: number, deeds = policy, personId = "ada") =>
    regardFor({
      holderId: "smith",
      personId,
      at,
      beliefs,
      relationships: [],
      deeds,
      policy: DEFAULT_RELATIONSHIP_POLICY,
    });

  it("follows each deed by how sure its holder is of it", () => {
    // Two thirds of 9000 is 6000 and of 3750 is 2500; a kindness gives back a quarter of 9000.
    const cases: [BeliefRevisedPayload[], object][] = [
      [[], { trust: 5000, distrust: 0, response: "welcome" }],
      [[believing("took")], { trust: 0, distrust: 6000, fear: 0, response: "refuse" }],
      [[believing("took", 3750)], { trust: 2500, distrust: 2500, response: "question" }],
      [[believing("shoved")], { distrust: 6000, fear: 6000, response: "avoid" }],
      [[believing("took"), believing("returned")], { distrust: 3750, response: "question" }],
      [[believing("gave")], { trust: 7250, affection: 2250, response: "welcome" }],
    ];
    for (const [beliefs, expected] of cases) expect(regard(beliefs, 100)).toMatchObject(expected);
    expect(regard([believing("took")], 100, policy, "bert")).toMatchObject({ distrust: 0 });
  });

  it("fades by world time however often it is asked, or holds, as the pack says", () => {
    const theftHeld = [believing("took")];
    const at = (time: number, deeds?: DeedPolicy) => regard(theftHeld, 100 + time, deeds).distrust;
    expect([0, WEEK / 2, WEEK / 2, WEEK / 2, WEEK].map((time) => at(time))).toEqual([
      6000, 3000, 3000, 3000, 0,
    ]);
    const grudge = policyOf({ regard: { took: { trust: -10000, fadesOverMs: null } } });
    expect([at(0, grudge), at(52 * WEEK, grudge)]).toEqual([9000, 9000]);
  });
});
