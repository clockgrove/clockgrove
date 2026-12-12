import { join } from "node:path";
import { executeWorldKernel, type WorldKernelInput } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { referenceMismatch } from "../../cli/reference.js";
import { createSimulatorPackPorts, runScenario } from "../../src/index.js";
import { type LoadedPack, loadPack, WORLDS_ROOT } from "../conformance/pack-source.js";
import { ports } from "./harness.js";

type Rec = Record<string, any>;

// Literal IDs of the learned-snack-dish output (its reference: worlds/fixture/reference/goldens/learned-snack-dish.json).
// The episodes cite the partition revision, which the rule tally's commands advance (issue 525).
const DISH_BELIEF = "belief:f32d811cf7a262e5279473ca7222307faa900e5b2ee3419115f7d79066195bfa";
const REVISION_1 =
  "belief-revision:6861724cfa5de1e4f248dfddc7a4e57689d6de9a8d689a06a3d03df086eb3ba5";
const REVISION_2 =
  "belief-revision:064439074786ea63f83aa1be69e2204b3d3f1e71d203392b409a136eff49d713";
const MEAL = "episode:c12103a1fd527798488800071ccce2405ef25ad2d31816064e680f657f65a64f";
const EMPTYING = "episode:e929b1a99890b1e16ebf4e76bc86e26960ebc71ab2577f048441e76b2fa7b49e";
// rain-shelter-comfort's final state hashes in its golden before #485 (a481772), when no run
// learned: one per run that golden recorded, `main` and `offline`.
const PRE_485_FINAL_STATE = "064b5f1f8023b54a5aefa033bfe5e50fc3cde007544dc3f3ed8cfa8c5f8b8d49";
// The reference pack's seed projection before issue 525 added the rule tally object.
const PRE_525_SEED_PROJECTION = "aeb375b68506e9f31591fca515228ca51f8ea4dd6e01f0b94d535bc6b6d91751";
const PRE_485_OFFLINE_FINAL_STATE =
  "288d5cb7fddc8ca164933b73ba3d8a3055ffc5ce836d2d3656b47af797077e83";

let pack: LoadedPack;
let artifact: unknown;
const scenario = (name: string): Rec => {
  const file = pack.scenarios.find((entry) => entry.name === name);
  if (file === undefined) throw new Error(`${name} is missing`);
  return decodeResource(file.bytes, `${name}.json`) as Rec;
};
const run = (name: string, extra: Record<string, unknown> = {}) =>
  runScenario({ artifact, source: pack.source, scenario: scenario(name) }, { ...ports, ...extra });

beforeAll(async () => {
  pack = await loadPack(join(WORLDS_ROOT, "fixture", "reference"));
  const built = await buildWorldPack(pack.source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`reference build failed: ${JSON.stringify(built.error)}`);
  artifact = built.value.artifact;
}, 120_000);

/** The reference pack as recorded before issue 525: without the rule tally object it added. */
async function before525(): Promise<{ source: LoadedPack["source"]; recorded: unknown }> {
  const manifest = pack.source.manifest;
  const resources = { ...pack.source.resources };
  const actors = [];
  for (const actor of manifest.actors) {
    if (actor.id === "fixture.rule-tally") continue;
    const original = decodeResource(resources[actor.path]!, actor.path) as Rec;
    const bytes = encodeResource({
      ...original,
      overrides: original.overrides.filter(
        (component: Rec) => component.type !== "clockgrove.personality",
      ),
    });
    resources[actor.path] = bytes;
    actors.push({ ...actor, sha256: await ports.sha256(bytes) });
  }
  delete resources["actors/rule-tally.json"];
  const source = {
    ...pack.source,
    manifest: {
      ...manifest,
      version: "1.6.0",
      actors,
      components: manifest.components.filter(
        (component: Rec) => component.type !== "clockgrove.personality",
      ),
      expectedSeedProjectionHash: PRE_525_SEED_PROJECTION,
    },
    resources,
  };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(`pre-525 reference build failed: ${JSON.stringify(built.error)}`);
  return { source, recorded: built.value.artifact };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("experience forms a revisable belief that changes a later choice", () => {
  it("learns from the meal, chooses the dish, revises on the emptying, with no model route", async () => {
    // Every model route disabled: no credential, and any network call fails the run.
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("VERCEL_AI_GATEWAY_API_KEY", "");
    vi.stubGlobal("fetch", () => {
      throw new Error("a model route was called");
    });
    const first = await run("learned-snack-dish");
    const second = await run("learned-snack-dish");
    if (!first.ok || !second.ok) throw new Error("learned-snack-dish refused");
    const reference = pack.goldens.find((entry) => entry.name === "learned-snack-dish")?.bytes;
    if (reference === undefined) throw new Error("the learned-snack-dish reference is missing");
    for (const output of [first.value.bytes, second.value.bytes])
      expect(
        await referenceMismatch(pack.directory, "learned-snack-dish", reference, output),
      ).toBeNull();

    const scenarioInput = {
      artifact,
      source: pack.source,
      scenario: { ...scenario("learned-snack-dish"), recording: "summarised" },
    };
    const observed = new Map<string, Rec[]>();
    const observedRun = await runScenario(scenarioInput, {
      ...ports,
      onLearningRecord(run, list, record) {
        expect(Object.isFrozen(record)).toBe(true);
        const key = `${run}/${list}`;
        const rows = observed.get(key) ?? [];
        rows.push(record);
        observed.set(key, rows);
      },
    });
    const compact = await runScenario(scenarioInput, ports);
    if (!observedRun.ok || !compact.ok) throw new Error("compact learned-snack-dish refused");
    expect(observedRun.value.bundle.bundleHash).toBe(compact.value.bundle.bundleHash);
    for (const run of first.value.bundle.runs as readonly Rec[]) {
      for (const list of ["decisions", "beliefs", "episodes", "consolidations"]) {
        expect(observed.get(`${run.name}/${list}`) ?? []).toEqual(
          list === "decisions" ? run.decisions : (run.cognition[list] ?? []),
        );
      }
    }

    const bundle = first.value.bundle as Rec;
    expect(bundle.assertions.filter((entry: Rec) => !entry.passed)).toEqual([]);
    const [main, control] = bundle.runs as [Rec, Rec];
    const meal = 8700000000n;
    const before = (entry: Rec) => entry.decision.simulationTime <= meal;
    expect(main.decisions.filter(before)).toEqual(control.decisions.filter(before));
    expect(main.decisions.filter(before).length).toBe(4);

    const [formed, revised] = main.cognition.beliefs.filter(
      (entry: Rec) => entry.beliefId === DISH_BELIEF,
    );
    expect([formed.eventId, formed.revision, formed.confidence, formed.status]).toEqual([
      REVISION_1,
      1,
      7500,
      "active",
    ]);
    expect([formed.episodeId, formed.provenance.acquisition]).toEqual([MEAL, "direct-perception"]);
    expect([revised.eventId, revised.revision, revised.previousRevisionId]).toEqual([
      REVISION_2,
      2,
      REVISION_1,
    ]);
    expect([revised.episodeId, revised.confidence, revised.status]).toEqual([
      EMPTYING,
      2500,
      "contradicted",
    ]);
    // Revision 1 and the episode it cites stay readable beside revision 2.
    expect(main.cognition.episodes.find((entry: Rec) => entry.episodeId === MEAL)).toMatchObject({
      sourceEventType: "resource.consumed",
      participants: ["fixture.keeper", "fixture.snack-dish"],
    });

    const keeper = (entries: Rec[]) =>
      entries
        .filter((entry) => entry.decision.objectId === "fixture.keeper" && !before(entry))
        .map(({ decision }) => [
          decision.simulationTime,
          decision.selectedAction.targetObjectId,
          decision.beliefRefs,
          decision.memoryRefs,
        ]);
    expect(keeper(main.decisions)).toEqual([
      [8726400000n, "fixture.snack-dish", [`learned:${DISH_BELIEF}@1`], [`learned:${MEAL}`]],
      // The keeper walks on to the dish it still believes in; the first re-check after the
      // emptying's revision finds the belief contradicted and turns it to the trash can.
      [8726400500n, "fixture.trash-can", [`learned:${DISH_BELIEF}@2`], []],
    ]);
    expect(keeper(control.decisions)).toEqual([[8726400000n, "fixture.trash-can", [], []]]);
    expect(
      control.cognition.beliefs.filter((entry: Rec) => entry.beliefId === DISH_BELIEF),
    ).toEqual([]);
  }, 120_000);

  it("replays a journal recorded before #485 with learning off to its recorded hashes", async () => {
    // That journal predates issue 525 too: it replays on the pack it was recorded with (without the
    // rule tally #525 added) and with rule execution off, as every pre-525 journal does.
    const { source, recorded } = await before525();
    const run = (name: string, extra: Record<string, unknown> = {}) =>
      runScenario(
        {
          artifact: recorded,
          source,
          scenario: {
            ...scenario(name),
            pack: { ...scenario(name).pack, version: "1.6.0" },
            rules: "off",
          },
        },
        { ...ports, ...extra },
      );
    const replayed = await run("rain-shelter-comfort", { recordedBeliefPolicy: null });
    if (!replayed.ok) throw new Error("rain-shelter-comfort refused");
    const runs = (replayed.value.bundle as Rec).runs as Rec[];
    const main = runs[0] as Rec;
    expect([main.cognition.beliefPolicy, main.cognition.learning, main.cognition.beliefs]).toEqual([
      "none",
      "off",
      [],
    ]);
    expect([main.finalStateHash, main.replay.matches]).toEqual([PRE_485_FINAL_STATE, true]);
    // Every run the pre-#485 golden recorded reaches its recorded hash.
    expect(runs.map((entry) => [entry.name, entry.finalStateHash, entry.replay.matches])).toEqual([
      ["main", PRE_485_FINAL_STATE, true],
      ["offline", PRE_485_OFFLINE_FINAL_STATE, true],
    ]);

    // The version that replay recorded, passed back as read, replays the same way.
    const again = await run("rain-shelter-comfort", {
      recordedBeliefPolicy: main.cognition.beliefPolicy,
    });
    if (!again.ok) throw new Error("rain-shelter-comfort refused its own recorded version");
    expect(
      ((again.value.bundle as Rec).runs as Rec[]).map((entry) => entry.finalStateHash),
    ).toEqual([PRE_485_FINAL_STATE, PRE_485_OFFLINE_FINAL_STATE]);

    const mismatched = await run("rain-shelter-comfort", {
      recordedBeliefPolicy: "fixture.belief@2",
    });
    expect(mismatched.ok ? null : [mismatched.error.code, mismatched.error.path]).toEqual([
      "MALFORMED_INPUT",
      "ports.recordedBeliefPolicy",
    ]);
  }, 120_000);
});

// stale-snack-dish (its reference: worlds/fixture/reference/goldens/stale-snack-dish.json): the
// keeper eats at the snack dish, the dish is emptied while the keeper is at the trash can, 15811
// units away (perception range 5000), and the keeper then decides hungry.
describe("an unseen food holder is judged by what the keeper believes", () => {
  const DISH = { kind: "seek-food", targetObjectId: "fixture.snack-dish" };
  const keeperDecisions = (runOf: Rec) =>
    (runOf.decisions as Rec[])
      .map((entry) => entry.decision)
      .filter((decision) => decision.objectId === "fixture.keeper");
  const at = (runOf: Rec, time: bigint) => {
    const found = keeperDecisions(runOf).find((decision) => decision.simulationTime === time);
    if (found === undefined) throw new Error(`no keeper decision at ${time}`);
    return found;
  };
  const dishOf = (decision: Rec) =>
    decision.candidates.find(
      (candidate: Rec) => candidate.action.targetObjectId === DISH.targetObjectId,
    );
  let main: Rec;
  let control: Rec;

  let firstInput: WorldKernelInput | undefined;

  beforeAll(async () => {
    const result = await run("stale-snack-dish", {
      driver: () => ({
        call: async (input: WorldKernelInput) => {
          firstInput ??= input;
          return executeWorldKernel(input);
        },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`stale-snack-dish refused: ${JSON.stringify(result.error)}`);
    const reference = pack.goldens.find((entry) => entry.name === "stale-snack-dish")?.bytes;
    if (reference === undefined) throw new Error("the stale-snack-dish reference is missing");
    expect(
      await referenceMismatch(pack.directory, "stale-snack-dish", reference, result.value.bytes),
    ).toBeNull();
    const bundle = result.value.bundle as Rec;
    expect(bundle.assertions.filter((entry: Rec) => !entry.passed)).toEqual([]);
    [main, control] = bundle.runs as [Rec, Rec];
  }, 120_000);

  it("gives the first kernel call the belief policy before the world has learned any entries", () => {
    expect(firstInput?.learnedCognition).toMatchObject({
      entries: [],
      contradicted: [],
      assumedFreshness: 7500,
    });
  });

  it("selects the emptied dish out of sight by its active belief, at the policy's assumed freshness", () => {
    const decision = at(main, 8726400000n);
    expect(decision.selectedAction).toEqual(DISH);
    expect(decision.beliefRefs).toEqual([`learned:${DISH_BELIEF}@1`]);
    const dish = dishOf(decision);
    // The dish holds none: today's scorer would have excluded it as `unavailable` at freshness 0.
    expect([dish.excludedReason, dish.features.perceived, dish.features.freshness]).toEqual([
      undefined,
      0n,
      7500n,
    ]);
    // The control, which never ate there, has no belief and keeps `not-perceived`.
    expect(dishOf(at(control, 8726400000n)).excludedReason).toBe("not-perceived");
  });

  it("perceives the empty dish on arrival, contradicts the belief, then excludes it as believed-unavailable", () => {
    const arrival = main.cognition.episodes.find(
      (entry: Rec) => entry.sourceEventType === "movement.completed",
    );
    expect(arrival).toMatchObject({
      simulationTime: 8726419207,
      participants: ["fixture.keeper", "fixture.snack-dish"],
      salience: { score: 4, threshold: 4, reason: "participant" },
    });
    const revised = main.cognition.beliefs.find(
      (entry: Rec) => entry.beliefId === DISH_BELIEF && entry.revision === 2,
    );
    expect([revised.episodeId, revised.evidence, revised.confidence, revised.status]).toEqual([
      arrival.episodeId,
      "contradicts",
      2500,
      "contradicted",
    ]);
    const next = at(main, 8766586047n);
    expect([dishOf(next).excludedReason, dishOf(next).features.perceived]).toEqual([
      "believed-unavailable",
      0n,
    ]);
    expect(next.beliefRefs).toContain(`learned:${DISH_BELIEF}@2`);
    expect(next.selectedAction).toEqual(at(control, 8766586047n).selectedAction);
  });

  it("keeps the true state for the dish it perceives, even while it still believes in it", () => {
    // The arrival's own decision runs before the belief is revised: the belief is still active,
    // but the keeper stands at the dish and sees it empty.
    const dish = dishOf(at(main, 8726419207n));
    expect([dish.excludedReason, dish.features.perceived, dish.features.freshness]).toEqual([
      "unavailable",
      10000n,
      0n,
    ]);
  });

  it("keeps today's choice when the scenario opts out of learning", async () => {
    const result = await runScenario(
      {
        artifact,
        source: pack.source,
        scenario: { ...scenario("stale-snack-dish"), learning: "off" },
      },
      ports,
    );
    if (!result.ok) throw new Error("stale-snack-dish refused with learning off");
    const off = (result.value.bundle as Rec).runs[0] as Rec;
    const dish = dishOf(at(off, 8726400000n));
    // No belief forms, so the dish out of view stays `not-perceived`, as before this change.
    expect([dish.excludedReason, dish.features.freshness]).toEqual(["not-perceived", 0n]);
    expect(at(off, 8726400000n).selectedAction).not.toEqual(DISH);
  });
});
