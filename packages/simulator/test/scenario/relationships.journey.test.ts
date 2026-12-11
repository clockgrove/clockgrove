import { join } from "node:path";
import {
  type RelationshipHistoryRevision,
  relationshipIdOf,
  relationshipPolicyOf,
  reviseWorldRelationships,
} from "@clockgrove/kernel";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
  "relationship:526bb4e44f382763ef654f2cd5a9ccb4b2a28835bcace33f7bf6c9a5d2083620";
const KEEPER_TRUST =
  "relationship:fcb158626336b94d4d101c16108ae992f50a8be753871a682916845335e2c944";
const KEEPER_FEAR = "relationship:dfe45ff5b55d17b0bb110dcc3a5ebe0cfbab1662ae3102cbe2c01eb28332ed5c";
const COMPANION_FAMILIARITY =
  "relationship:4ed6d2de1450ef182ad73d084ad3f6497693a12b6e6b10dc69d17d7f060e5923";
const TRUST_REVISION_21 =
  "relationship-revision:9a3f6767969917d101d54d3c8192cf19ec9ed508956bd309d4f309111c383da0";
const TRUST_REVISION_22 =
  "relationship-revision:57f1eb73c2b83f160670a28fe3eab7603d1a964a298189174be61243972dc4fa";
const THEFT_PERCEPTION =
  "perception:9de4682600c940d2bd600833056ad48720da8965b28248db9fa25de0c9b398ef";
const THEFT_EVENT = "eventid_1a48356762206fd8";

let pack: LoadedPack;
let artifact: unknown;
let familiarNeighbour: Rec;
const step = (key: string): Rec => {
  const found = (familiarNeighbour.steps as Rec[]).find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`familiar-neighbour has no step ${key}`);
  return found;
};
// The shortest span of familiar-neighbour that shows a claim, run in-process. The whole scenario,
// two decay intervals included, is matched with its reference by the conformance suite.
const runSpan = (
  steps: Rec[],
  observation?: Parameters<typeof runScenario>[1]["onLearningRecord"],
) =>
  runScenario(
    { artifact, source: pack.source, scenario: { ...familiarNeighbour, assertions: [], steps } },
    observation ? { ...ports, onLearningRecord: observation } : ports,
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

/**
 * familiar-neighbour through the companion's first decays: every step, the last advance stopped at
 * `DECAY_SPAN_END`, an hour after both of its edges toward the dependent first decay (the whole
 * scenario, two decay intervals included, is matched with its reference by the conformance suite).
 */
const DECAY_SPAN_END = 9_340_000_000n;
async function throughFirstDecay(): Promise<Rec> {
  const steps = (familiarNeighbour.steps as Rec[]).map((entry, index, all) =>
    index === all.length - 1 ? { ...entry, to: DECAY_SPAN_END } : entry,
  );
  const cuts = new Map<string, Rec[]>();
  const result = await runSpan(steps, (name, list, record) => {
    if (list !== "consolidations") return;
    const rows = cuts.get(name) ?? [];
    rows.push(record);
    cuts.set(name, rows);
  });
  if (!result.ok) throw new Error(`familiar-neighbour refused: ${JSON.stringify(result.error)}`);
  const decoded = decodeCanonicalBytes(result.value.bytes);
  if (!decoded.ok) throw new Error("the familiar-neighbour output does not decode");
  const bundle = decoded.value as Rec;
  for (const run of bundle.runs as Rec[])
    expect(cuts.get(run.name)).toEqual(run.cognition.consolidations);
  return bundle;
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

  it("applies the companion's belief and relationship decay on their own policy intervals", async () => {
    // The world state the scenario's output holds just before the companion's first decay: each of its edges
    // toward the dependent, last reinforced by its final sighting of an arrival. Nothing is replayed:
    // the kernel's relationship fold, as the runner calls it, advances only that edge's clock.
    const run = ((await throughFirstDecay()).runs as Rec[])[0] as Rec;
    const belief = (run.cognition.beliefs as Rec[]).find(
      (entry) =>
        entry.provenance.ownerActorId === "fixture.companion" &&
        entry.proposition.subject === "fixture.den-stash" &&
        entry.revision === 3,
    );
    expect(belief).toMatchObject({
      status: "weakened",
      simulationTime: 8_985_600_000,
      confidence: 7500,
    });
    expect(run.cognition.consolidations).toContainEqual(
      expect.objectContaining({
        consolidationId: belief!.consolidationId,
        committedEventIds: expect.arrayContaining([belief!.eventId]),
      }),
    );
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

it("canonical death freezes outgoing relationships and only revises perceived existing ties", async () => {
  const result = await runSpan([
    ...throughTheft(),
    { key: "death", kind: "advance", mode: "fast-forward", to: 10_972_800_000n },
  ]);
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  const run = (result.value.bundle as Rec).runs[0];
  const rows = run.cognition.relationships as Rec[];
  expect(
    rows.filter(
      (row) => row.fromActorId === "fixture.keeper" && row.simulationTime >= 10_800_000_000,
    ),
  ).toEqual([]);
  const deaths = rows.filter((row) => row.cause === "death");
  for (const death of deaths) {
    const previous = rows.find(
      (row) => row.relationshipId === death.relationshipId && row.revision === death.revision - 1,
    );
    expect(previous).toBeDefined();
    expect(death.magnitude).toBe(previous!.magnitude);
    expect(death.reinforcedAt).toBe(previous!.reinforcedAt);
    expect(death.provenance.sources).toContainEqual(
      expect.objectContaining({ kind: "perception", id: death.evidence.perceptionId }),
    );
    expect(death.evidence.kind).toBe("death");
  }
});
