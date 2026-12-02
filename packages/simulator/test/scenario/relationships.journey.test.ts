import { join } from "node:path";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

// Literal IDs of the familiar-neighbour golden (worlds/fixture/reference/goldens/familiar-neighbour.json).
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
  "perception:13b4cdbe92b89ac102ba8ba2794c9004a6ce2d2f06a0887ad0f5bbd0d5c75c5d";
const THEFT_EVENT = "eventid_f308f4564f97077a";

let pack: LoadedPack;
let artifact: unknown;
let familiarNeighbour: Rec;
const step = (key: string): Rec => {
  const found = (familiarNeighbour.steps as Rec[]).find((entry) => entry.key === key);
  if (found === undefined) throw new Error(`familiar-neighbour has no step ${key}`);
  return found;
};
// The shortest span of familiar-neighbour that shows a claim, run in-process. The whole scenario,
// two decay intervals included, is the golden's, which the conformance suite runs and matches.
const runSpan = (steps: Rec[], extra: Record<string, unknown> = {}) =>
  runScenario(
    { artifact, source: pack.source, scenario: { ...familiarNeighbour, assertions: [], steps } },
    { ...ports, ...extra },
  );
// Up to the theft: the 21 arrivals, the keeper's hungry walk to the dish and the dependent's meal.
const throughTheft = () => {
  const keys = (familiarNeighbour.steps as Rec[]).map((entry) => entry.key as string);
  return keys.slice(0, keys.indexOf("theft") + 1).map(step);
};
let theftRun: Promise<Rec>;
const liveTheftRun = (): Promise<Rec> => {
  theftRun ??= runSpan(throughTheft()).then((result) => {
    if (!result.ok) throw new Error(`familiar-neighbour refused: ${JSON.stringify(result.error)}`);
    return result.value as Rec;
  });
  return theftRun;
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
    perceptions.length = 0;
    const first = await liveTheftRun();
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

  it("decays an edge by the declared amount per type once a simulated week passes unreinforced", async () => {
    // The keeper is fed (so it does not wander hungry), the dependent arrives once, and the clock
    // runs one decay interval past the companion's sight of that arrival.
    const result = await runSpan([
      step("before-visits"),
      step("meal"),
      step("visit-01"),
      { key: "one-week", kind: "advance", mode: "fast-forward", to: 9304900000n },
    ]);
    if (!result.ok) throw new Error("familiar-neighbour refused");
    const revisions = (
      (result.value.bundle as Rec).runs[0].cognition.relationships as Rec[]
    ).filter((entry) => entry.fromActorId === "fixture.companion");
    const edge = (type: string) =>
      revisions
        .filter((entry) => entry.type === type)
        .map((entry) => [
          entry.revision,
          entry.cause,
          entry.magnitude,
          entry.simulationTime,
          entry.reinforcedAt,
        ]);
    // Reinforced once at 8700015435 (+500 familiarity, +100 trust); 604800000 ms later each loses
    // its type's declared decay (250 and 100), with no evidence and the same reinforcement time.
    expect(edge("familiarity")).toEqual([
      [1, "evidence", 500, 8700015435, 8700015435],
      [2, "decay", 250, 9304815435, 8700015435],
    ]);
    expect(edge("trust")).toEqual([
      [1, "evidence", 100, 8700015435, 8700015435],
      [2, "decay", 0, 9304815435, 8700015435],
    ]);
    expect(
      revisions.filter((entry) => entry.cause === "decay").map((entry) => entry.evidence),
    ).toEqual([null, null]);
    expect(revisions.find((entry) => entry.type === "familiarity")?.relationshipId).toBe(
      COMPANION_FAMILIARITY,
    );
  }, 60_000);

  it("replays a journal recorded before #541 with relationships off and the same decisions", async () => {
    const live = await liveTheftRun();
    const replayed = await runSpan(throughTheft(), { recordedRelationshipPolicy: null });
    if (!replayed.ok) throw new Error("familiar-neighbour refused");
    const [liveRun, replayRun] = [live.bundle, replayed.value.bundle].map(
      (bundle) => (bundle as Rec).runs[0] as Rec,
    ) as [Rec, Rec];
    expect([replayRun.cognition.relationshipPolicy, replayRun.cognition.relationships]).toEqual([
      "none",
      [],
    ]);
    // Nothing reads relationships: decisions, commands and the final state are the live run's,
    // the keeper's hungry decision to walk to the dish included.
    expect(liveRun.decisions.length).toBeGreaterThan(0);
    expect(replayRun.decisions).toEqual(liveRun.decisions);
    expect(replayRun.commands).toEqual(liveRun.commands);
    expect([replayRun.finalStateHash, replayRun.replay.matches]).toEqual([
      liveRun.finalStateHash,
      true,
    ]);

    const mismatched = await runSpan(throughTheft(), {
      recordedRelationshipPolicy: "fixture.relationship@2",
    });
    expect(mismatched.ok ? null : [mismatched.error.code, mismatched.error.path]).toEqual([
      "MALFORMED_INPUT",
      "ports.recordedRelationshipPolicy",
    ]);
  }, 60_000);
});
