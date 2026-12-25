// test-tier: 0
// test-seconds: 0.1
// test-claim: A guess rests only on its holder's own beliefs, is weaker than what is seen, gives way
//   to it, and lapses with its grounds

import {
  type BeliefRevisedPayload,
  decodeBeliefRevised,
  type EpisodeRecordedPayload,
} from "@clockgrove/contracts";
import { describe, expect, it } from "vitest";
import {
  type BeliefEvidenceInput,
  type BeliefHistoryRevision,
  beliefRevisionId,
  consolidationCandidates,
  consolidationMaintenanceDrafts,
  DEFAULT_BELIEF_POLICY_RESOURCE,
  DEFAULT_CONSOLIDATION_POLICY,
  decodeBeliefPolicy,
  deedIdOf,
  learnedCognition,
  type ObservedDeed,
  type PerceivedCognition,
  reviseWorldBeliefs,
} from "../src/index.js";

const scope = { worldId: "world", timelineId: "live" };
const any = (name: string) => ({ any: name });
const policy = decodeBeliefPolicy(
  {
    ...DEFAULT_BELIEF_POLICY_RESOURCE,
    guesses: [
      {
        id: "key-by-lamp",
        actorIds: ["kit"],
        when: [
          { relation: "is-at", subjectId: "lamp", placeId: any("place") },
          { relation: "is-at", subjectId: "ledger", placeId: any("place") },
        ],
        conclude: { relation: "is-at", subjectId: "key", placeId: any("place") },
        confidence: 9999,
      },
      {
        id: "taker-has-it",
        actorIds: ["kit"],
        when: [{ relation: "took", thingId: any("thing"), doerId: any("taker") }],
        conclude: { relation: "is-at", subjectId: any("thing"), placeId: any("taker") },
        confidence: 6000,
      },
      {
        id: "where-the-key-is-there-is-food",
        actorIds: ["kit"],
        when: [{ relation: "is-at", subjectId: "key", placeId: any("place") }],
        conclude: { relation: "relieves-hunger", subjectId: any("place") },
        confidence: 5000,
      },
    ],
  },
  "pack.belief@1",
);

/** What each character comes to believe, one episode of its own at a time. */
function minds() {
  const history: BeliefHistoryRevision[] = [];
  let time = 0;
  const learn = (owner: string, more: Partial<PerceivedCognition>) => {
    time += 100;
    const label = more.testimony === undefined ? "direct" : "hearsay";
    const episode = {
      episodeId: `episode:${time}`,
      provenance: {
        ownerActorId: owner,
        sources: [
          { kind: "perception", id: `perception:${time}`, revision: time },
          { kind: "event", id: `event:${time}`, revision: time },
        ],
        acquisition: label === "direct" ? "direct-perception" : "testimony",
        epistemic: label,
        policyVersion: "test@1",
        modelVersion: "none",
      },
      label,
      perceptionIds: [`perception:${time}`],
      sourceEventId: `event:${time}`,
      sourceEventType: "belief.acted",
      salience: { policyVersion: "test@1", score: 5, threshold: 4, reason: "x" },
      simulationTime: time,
      place: { spaceId: "hall", regionIds: [] },
      participants: [owner],
    } satisfies EpisodeRecordedPayload;
    const { revisions } = reviseWorldBeliefs(
      [
        {
          commandId: `command:${time}`,
          draft: { type: "EpisodeRecorded", actorId: owner, payload: episode } as never,
          ...more,
        },
      ],
      { policy, scope, history },
    );
    // Every revision is one the journal would take.
    for (const { payload } of revisions) decodeBeliefRevised(payload);
    history.push(...revisions);
    return revisions.map(({ payload }) => payload);
  };
  const at = (subject: string, placeId: string, evidence: "supports" | "contradicts") =>
    ({ relation: "is-at", subject, placeId, evidence }) satisfies BeliefEvidenceInput;
  return {
    history,
    sees: (owner: string, thing: string, place: string) =>
      learn(owner, { whereabouts: [at(thing, place, "supports")] }),
    misses: (owner: string, thing: string, place: string) =>
      learn(owner, { whereabouts: [at(thing, place, "contradicts")] }),
    told: (owner: string, speakerId: string, subjectId: string, placeId: string) =>
      learn(owner, { testimony: { speakerId, subjectId, relation: "is-at", placeId } }),
    deed(owner: string, kind: "took" | "returned", doerId: string, thingId: string) {
      const known = { confidence: 9000, source: "seen", since: time + 100 } as const;
      const seen = { at: time + 100, atRevision: time + 100, source: "seen" } as const;
      return learn(owner, {
        deeds: [
          {
            deedId: deedIdOf("world", `event:${time + 100}`),
            kind,
            confidence: 9000,
            deed: { ...seen, since: time + 100, thingId, doer: { personId: doerId, ...known } },
          } as ObservedDeed,
        ],
      });
    },
    /** Upkeep fades what `owner` believes, once each belief has been quiet long enough. */
    fade(owner: string) {
      time += DEFAULT_CONSOLIDATION_POLICY.decayIntervalMs;
      const own = history.filter(({ payload }) => payload.provenance.ownerActorId === owner);
      const drafts = consolidationMaintenanceDrafts({
        ...{ consolidationId: `consolidation:${"1".repeat(64)}`, timelineId: "live" },
        ...{ actorId: owner, policy: DEFAULT_CONSOLIDATION_POLICY, simulationTime: time },
        revisions: own.map(({ payload }) => ({
          eventId: beliefRevisionId(payload.beliefId, "live", payload.revision),
          payload,
        })),
        ...{ episodes: [], inaccessibleEpisodeIds: [] },
      });
      for (const { payload } of drafts)
        history.push({ timelineId: "live", payload: decodeBeliefRevised(payload) });
    },
    /** The latest word on where `owner` believes `thing` is, by place. */
    where(owner: string, thing: string) {
      const latest = new Map<string, BeliefRevisedPayload>();
      for (const { payload } of history)
        if (payload.provenance.ownerActorId === owner && payload.proposition.subject === thing)
          latest.set(payload.proposition.object, payload);
      return Object.fromEntries(
        [...latest].map(([place, { status, confidence, provenance }]) => [
          place,
          [status, confidence, provenance.epistemic],
        ]),
      );
    },
  };
}

describe("guessing", () => {
  it("joins what one character believes, and nobody else's knowledge", () => {
    const mind = minds();
    mind.sees("kit", "lamp", "shed");
    // Someone else knows the other half, and someone without the rule knows both.
    mind.sees("ada", "ledger", "shed");
    mind.sees("ada", "lamp", "shed");
    expect([mind.where("kit", "key"), mind.where("ada", "key")]).toEqual([{}, {}]);
    // In another place the two do not go together either.
    mind.sees("kit", "ledger", "barn");
    expect(mind.where("kit", "key")).toEqual({});

    const [ledger, guess, ...more] = mind.sees("kit", "ledger", "shed");
    // The guess about the key is ground for no further one, so nothing is guessed about food.
    expect(more).toEqual([]);
    const lamp = mind.history[0]!.payload;
    const cited = [lamp, ledger!].map(({ beliefId, revision }) => ({ beliefId, revision }));
    expect(guess).toMatchObject({
      proposition: { subject: "key", relation: "is-at", object: "shed" },
      // Below the 7500 of what is seen once, whatever the rule says.
      confidence: 7499,
      guess: { source: "guessed", ruleId: "key-by-lamp", from: cited },
      provenance: {
        acquisition: "inference",
        epistemic: "inferred",
        policyVersion: "pack.belief@1",
        modelVersion: "none",
        sources: [
          ...ledger!.provenance.sources,
          ...cited.map(({ beliefId }) => ({
            kind: "event",
            id: beliefRevisionId(beliefId, "live", 1),
            revision: 1,
          })),
        ],
      },
    });
    // The model that weighs old episodes is never asked about a guess.
    const item = { kind: "belief", id: guess!.beliefId, eventId: "guess", revision: 1 };
    const seen = { ...item, kind: "episode", id: "episode:1", eventId: "seen" };
    const later = { episodeId: "episode:1", label: "direct", simulationTime: 10_000 };
    const asked = (belief: BeliefRevisedPayload) =>
      consolidationCandidates(
        { actorId: "kit", items: [{ ...item, id: belief.beliefId }, seen] } as never,
        new Map([
          ["guess", belief as object],
          ["seen", { ...later, participants: ["kit", belief.proposition.subject] }],
        ]) as never,
        8,
      ).length;
    expect([asked(guess!), asked(ledger!)]).toEqual([0, 1]);
  });

  it("gives way to what is seen, there or elsewhere, and to nothing less", () => {
    const mind = minds();
    mind.deed("kit", "took", "ada", "jar");
    expect(mind.where("kit", "jar")).toEqual({ ada: ["active", 5400, "inferred"] });
    // Passed on, it is worth no more than its teller's own certainty: half of 5400.
    mind.told("sam", "kit", "jar", "ada");
    expect(mind.where("sam", "jar")).toEqual({ ada: ["active", 2700, "hearsay"] });

    // Seeing that it is so replaces the guess; seeing that it is not ends it for good.
    mind.sees("kit", "jar", "ada");
    expect(mind.where("kit", "jar")).toEqual({ ada: ["active", 7500, "direct"] });
    mind.deed("kit", "took", "ben", "jug");
    mind.misses("kit", "jug", "ben");
    mind.sees("kit", "jar", "ada");
    expect(mind.where("kit", "jug")).toEqual({ ben: ["contradicted", 0, "direct"] });
    // Only a deed done since can put it back there.
    mind.deed("kit", "took", "ben", "jug");
    expect(mind.where("kit", "jug")).toEqual({ ben: ["active", 5400, "inferred"] });

    mind.deed("kit", "took", "ada", "pan");
    mind.sees("kit", "pan", "barn");
    expect(mind.where("kit", "pan")).toEqual({
      ada: ["superseded", 0, "inferred"],
      barn: ["active", 7500, "direct"],
    });
    const latest = new Map(mind.history.map(({ payload }) => [payload.beliefId, payload]));
    const { whereabouts, contradicted } = learnedCognition("kit", [...latest.values()], [], policy);
    expect(
      whereabouts!.map(({ thingId, placeId, seen }) => `${thingId} ${placeId} ${seen}`).sort(),
    ).toEqual(["jar ada true", "jug ben false", "pan barn true"]);
    // A guess given up is not something it found to be false.
    expect(contradicted!.map(({ targetObjectId }) => targetObjectId)).toEqual(["jug"]);
  });

  it("lapses when what it came from no longer holds", () => {
    const mind = minds();
    mind.deed("kit", "took", "ada", "jar");
    mind.deed("kit", "took", "ben", "jar");
    expect(mind.where("kit", "jar")).toEqual({
      ada: ["superseded", 0, "inferred"],
      ben: ["active", 5400, "inferred"],
    });
    mind.deed("kit", "returned", "ben", "jar");
    expect(mind.where("kit", "jar").ben).toEqual(["superseded", 0, "inferred"]);

    mind.sees("kit", "lamp", "shed");
    mind.sees("kit", "ledger", "shed");
    mind.misses("kit", "lamp", "shed");
    expect(mind.where("kit", "key")).toEqual({ shed: ["superseded", 0, "inferred"] });
    // The same grounds again bring the same guess again.
    mind.sees("kit", "lamp", "shed");
    expect(mind.where("kit", "key")).toEqual({ shed: ["active", 7499, "inferred"] });
  });

  it("fades, and is made no surer by other news", () => {
    const mind = minds();
    mind.deed("kit", "took", "ada", "jar");
    mind.fade("kit");
    mind.sees("kit", "lamp", "shed");
    const faded = 5400 - DEFAULT_CONSOLIDATION_POLICY.decayAmount;
    expect(mind.where("kit", "jar")).toEqual({ ada: ["weakened", faded, "inferred"] });
    // It is a guess still, which one look settles.
    mind.misses("kit", "jar", "ada");
    expect(mind.where("kit", "jar")).toEqual({ ada: ["contradicted", 0, "direct"] });
  });
});
