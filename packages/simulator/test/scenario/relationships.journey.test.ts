import { join } from "node:path";
import {
  type RelationshipHistoryRevision,
  relationshipIdOf,
  relationshipPolicyOf,
  reviseWorldRelationships,
} from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { compareWithReference } from "../../cli/reference.js";
import { decodeCanonicalBytes } from "../../src/canonical-decode.js";
import { createSimulatorPackPorts, runScenario } from "../../src/index.js";
import { type LoadedPack, loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports } from "./harness.js";

type Rec = Record<string, any>;

// A passthrough over the kernel's pure cognition fold: the runner's bytes are unchanged, and the test
// reads every `PerceptionRecorded` the run settled, which the bundle does not carry.
const perceptions: Rec[] = [];
vi.mock("@clockgrove/kernel", async (importOriginal) => {
  const kernel = await importOriginal<typeof import("@clockgrove/kernel")>();
  return {
    ...kernel,
    foldWorldCognition: (...args: Parameters<typeof kernel.foldWorldCognition>) => {
      const folded = kernel.foldWorldCognition(...args);
      for (const { draft } of folded.perceptions)
        if (draft.type === "PerceptionRecorded") perceptions.push(draft.payload as Rec);
      return folded;
    },
  };
});

// Literal IDs of the familiar-neighbour output (its reference: worlds/fixture/reference/goldens/familiar-neighbour.json).
const KEEPER_FAMILIARITY =
  "relationship:2ba142edcb4fa104907450c7b5d4e56d2a7e8f58fb7b8243f36776a5ab40b224";
const KEEPER_TRUST =
  "relationship:86694f190584398ab0d6175e0b3fc1db0cc12a2446df65b28e5991588cd3b1af";
const KEEPER_FEAR = "relationship:7eaa5dce2be0179a7f9fd4c89864574e4abfe04651d8ce480c4bd4dcd39b4d03";
const COMPANION_FAMILIARITY =
  "relationship:838dfa2e3a6952bc95664d8ada4666b1e8fcaf7b0745b50a21f0d5ff20bdbbeb";
const TRUST_REVISION_21 =
  "relationship-revision:cbafbf8e22ad055c2ade6e6e00d352230a3effa7c924ffff0c1076a6d7c25483";
const TRUST_REVISION_22 =
  "relationship-revision:d392689d43be5fdddd9839d43ab1460def4e51111215746770fb1f7588e4ac70";
const THEFT_PERCEPTION =
  "perception:0668cc0797fbaa74ecd768e97b1d9d8f947ceab8b2184efaf81bf01330adb293";
const THEFT_EVENT = "eventid_1624c873a57cc656";

let pack: LoadedPack;
let artifact: unknown;
let familiarNeighbour: Rec;
const step = (key: string): Rec => {
  const found = (familiarNeighbour.steps as Rec[]).find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`familiar-neighbour has no step ${key}`);
  return found;
};
// The shortest span of familiar-neighbour that shows a claim, run in-process. Only the decay claim
// runs the whole scenario, two decay intervals included, and matches it with the reference.
const runSpan = (steps: Rec[]) =>
  runScenario(
    { artifact, source: pack.source, scenario: { ...familiarNeighbour, assertions: [], steps } },
    ports,
  );
// Up to the theft: the 21 arrivals, the keeper's hungry walk to the dish and the dependent's meal.
const throughTheft = () => {
  const keys = (familiarNeighbour.steps as Rec[]).map((entry) => entry.key as string);
  return keys.slice(0, keys.indexOf("theft") + 1).map(step);
};
beforeAll(async () => {
  pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`reference build failed: ${JSON.stringify(built.error)}`);
  artifact = built.value.artifact;
  const file = pack.scenarios.find((entry) => entry.name === "familiar-neighbour");
  if (file === undefined) throw new Error("familiar-neighbour is missing");
  familiarNeighbour = decodeResource(file.bytes, "familiar-neighbour.json") as Rec;
}, 60_000);

/** The whole familiar-neighbour output, decoded, after checking it is the one its reference records. */
async function wholeScenario(): Promise<Rec> {
  const result = await runScenario(
    { artifact, source: pack.source, scenario: familiarNeighbour },
    ports,
  );
  if (!result.ok) throw new Error(`familiar-neighbour refused: ${JSON.stringify(result.error)}`);
  const reference = pack.goldens.find((entry) => entry.name === "familiar-neighbour");
  if (reference === undefined) throw new Error("the familiar-neighbour reference is missing");
  expect(compareWithReference(reference.bytes, result.value.bytes)).toEqual({ match: true });
  const decoded = decodeCanonicalBytes(result.value.bytes);
  if (!decoded.ok) throw new Error("the familiar-neighbour output does not decode");
  return decoded.value as Rec;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("actors form attributed, asymmetric relationships from their own experience", () => {
  it("grows familiarity per arrival to the cap and weakens trust on harm, byte-identically with no model route", async () => {
    // Every model route disabled: no credential, and any network call fails the run.
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.stubGlobal("fetch", () => {
      throw new Error("a model route was called");
    });
    // This test's own run, inside the stubs: `seen` is what it settled, whatever ran before it.
    perceptions.length = 0;
    const live = await runSpan(throughTheft());
    if (!live.ok) throw new Error(`familiar-neighbour refused: ${JSON.stringify(live.error)}`);
    const first = live.value as Rec;
    const seen = perceptions.slice();
    const second = await runSpan(throughTheft());
    if (!second.ok) throw new Error("familiar-neighbour refused");
    expect(Buffer.from(second.value.bytes).equals(Buffer.from(first.bytes))).toBe(true);

    const bundle = first.bundle as Rec;
    const cognition = (bundle.runs as Rec[])[0]?.cognition as Rec;
    expect(cognition.relationshipPolicy).toBe("fixture.relationship@1");
    const revisions = cognition.relationships as Rec[];
    const of = (id: string) => revisions.filter((entry) => entry.relationshipId === id);

    // The keeper's own sight of each of the dependent's 21 arrivals: +500 each, held at the cap.
    const arrivals = of(KEEPER_FAMILIARITY).filter((entry) => entry.cause === "evidence");
    expect(arrivals.slice(0, 21).map((entry) => entry.magnitude)).toEqual([
      500, 1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 5500, 6000, 6500, 7000, 7500, 8000,
      8500, 9000, 9500, 10000, 10000,
    ]);
    expect(arrivals.slice(0, 21).map((entry) => entry.revision)).toEqual(
      Array.from({ length: 21 }, (_, index) => index + 1),
    );
    for (const entry of arrivals.slice(0, 21)) {
      expect([entry.fromActorId, entry.toActorId, entry.provenance.ownerActorId]).toEqual([
        "fixture.keeper",
        "fixture.dependent",
        "fixture.keeper",
      ]);
      expect(entry.evidence.kind).toBe("presence");
    }
    expect(new Set(arrivals.map((entry) => entry.evidence.perceptionId)).size).toBe(
      arrivals.length,
    );
    // The dependent is in the keeper's space, but the perception policy reduces everything it
    // perceives, and a reduced perception names no actor: none of its perceptions, the keeper's
    // arrival at the dish included, is a perception of the keeper. It holds nothing toward anyone.
    const actorOf = new Map(
      (bundle.runs[0].events as Rec[]).map((event) => [event.eventId, event.payload.objectId]),
    );
    const dependentSaw = seen.filter(
      (entry) => entry.provenance.ownerActorId === "fixture.dependent",
    );
    expect(
      dependentSaw.some((entry) => actorOf.get(entry.sourceEventId) === "fixture.keeper"),
    ).toBe(true);
    for (const entry of dependentSaw) {
      expect(entry.detailLevel).toBe("reduced");
      expect(entry.perceived?.actorId).toBeUndefined();
    }
    expect(revisions.filter((entry) => entry.fromActorId === "fixture.dependent")).toEqual([]);
    // Every edge comes from its owner's own experience: each evidence revision cites a full-detail
    // perception the owner recorded of the actor the edge points to.
    const byId = new Map(seen.map((entry) => [entry.perceptionId, entry]));
    for (const entry of revisions.filter((revision) => revision.cause === "evidence")) {
      const cited = byId.get(entry.evidence.perceptionId) as Rec;
      expect([
        cited.provenance.ownerActorId,
        cited.detailLevel,
        cited.perceived.actorId,
        cited.sourceEventId,
      ]).toEqual([entry.fromActorId, "full", entry.toActorId, entry.evidence.sourceEventId]);
    }

    // The dependent eats at the dish the keeper walks to, in its sight: a new trust revision cites it.
    const trust = of(KEEPER_TRUST);
    const harmed = trust.find((entry) => entry.eventId === TRUST_REVISION_22) as Rec;
    expect([harmed.revision, harmed.magnitude, harmed.previousRevisionId]).toEqual([
      22,
      0,
      TRUST_REVISION_21,
    ]);
    expect([harmed.cause, harmed.evidence, harmed.simulationTime]).toEqual([
      "evidence",
      { kind: "harm", perceptionId: THEFT_PERCEPTION, sourceEventId: THEFT_EVENT },
      8726400001,
    ]);
    // The earlier revision and its evidence stay readable.
    const before = trust.find((entry) => entry.eventId === TRUST_REVISION_21) as Rec;
    expect([before.revision, before.magnitude, before.evidence.kind]).toEqual([
      21,
      2100,
      "presence",
    ]);
    expect(of(KEEPER_FEAR)[0]).toMatchObject({
      revision: 1,
      magnitude: 1500,
      evidence: { kind: "harm", perceptionId: THEFT_PERCEPTION },
    });
  }, 60_000);

  it("decays an edge by its type's declared amount exactly one interval after its last reinforcement, not a millisecond before", async () => {
    // The world state the scenario's output holds just before the companion's first decay: each of its edges
    // toward the dependent, last reinforced by its final sighting of an arrival. Nothing is replayed:
    // the kernel's relationship fold, as the runner calls it, advances only that edge's clock.
    const run = ((await wholeScenario()).runs as Rec[])[0] as Rec;
    const scope = { worldId: run.finalState.worldId, timelineId: run.finalState.timelineId };
    const records = run.cognition.relationships as Rec[];
    const policy = relationshipPolicyOf([
      {
        id: "fixture.relationship",
        version: 1,
        value: JSON.parse(
          new TextDecoder().decode(pack.resourceBytes["policies/relationship.json"]),
        ),
      },
    ]);
    expect(policy.policyVersion).toBe(run.cognition.relationshipPolicy);
    const interval = policy.decayIntervalMs;
    expect(interval).toBe(604800000);

    for (const [type, before, after] of [
      ["familiarity", 10000, 9750],
      ["trust", 2100, 2000],
    ] as const) {
      const relationshipId = relationshipIdOf(
        scope.worldId,
        "fixture.companion",
        "fixture.dependent",
        type,
      );
      if (type === "familiarity") expect(relationshipId).toBe(COMPANION_FAMILIARITY);
      const edge = records.filter((entry) => entry.relationshipId === relationshipId);
      const firstDecay = edge.findIndex((entry) => entry.cause === "decay");
      const latest = edge[firstDecay - 1] as Rec;
      const { call: _call, eventId: _eventId, payloadHash: _payloadHash, ...payload } = latest;
      expect([latest.cause, latest.magnitude, latest.reinforcedAt]).toEqual([
        "evidence",
        before,
        latest.simulationTime,
      ]);
      const fold = (decayUntil: number) =>
        reviseWorldRelationships([], {
          policy,
          scope,
          history: [{ timelineId: scope.timelineId, payload } as RelationshipHistoryRevision],
          decayUntil,
          decayCommandId: "decay-boundary",
        });

      // Just under the interval: no decay revision.
      expect(fold(latest.reinforcedAt + interval - 1)).toEqual([]);
      // At the interval: one revision, the type's declared decay, no evidence, the same
      // reinforcement time; it is the revision the runner settled in the output.
      const decayed = fold(latest.reinforcedAt + interval);
      expect(decayed).toHaveLength(1);
      const { draft } = decayed[0] as { draft: Rec };
      expect([
        draft.payload.revision,
        draft.payload.cause,
        draft.payload.magnitude,
        draft.payload.evidence,
        draft.payload.reinforcedAt,
        draft.payload.simulationTime,
      ]).toEqual([
        latest.revision + 1,
        "decay",
        before - policy.types[type].decay,
        null,
        latest.reinforcedAt,
        latest.reinforcedAt + interval,
      ]);
      expect(after).toBe(before - policy.types[type].decay);
      const settled = edge[firstDecay] as Rec;
      expect([draft.eventId, draft.payloadHash]).toEqual([settled.eventId, settled.payloadHash]);
    }
  });
});
