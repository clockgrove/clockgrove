// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.4
// test-claim: At the cleanup threshold the dead move to the lineage instead of the birth being refused

// Population over generations (#358): births still move the dead at the original cleanup threshold
// so existing histories replay identically even with a larger population limit.
import { replayWorldEvents, resolveLifecycleLinks } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import { canonicalSerialize, LiveWorld } from "../src/index.js";
import { executeWorldKernel } from "../src/world.js";
import { commandInput } from "./environment.scenario.js";
import {
  eventsOf,
  type LifeWorld,
  type Loose,
  lifeChain,
  lifecycleSample,
  lifeWorldFromSample,
  payloadOf,
  SURE_SPEC,
  timeOf,
} from "./lifecycle.scenario.js";
import { movementInput } from "./spatial.scenario.js";

const DEAD = Array.from({ length: 127 }, (_, index) => `d-${String(index).padStart(3, "0")}`);
const deadEntities = (state: LifeWorld["state"]) =>
  state.entities.filter((entity) => entity.lifecycle?.status === "dead").length;

/** The founder `a-resident`, child of `d-000`, and a cohort of lifespan-dead adults. */
async function atCleanup(encounter = false, cohort = DEAD): Promise<LifeWorld> {
  const sample = lifecycleSample({
    ...SURE_SPEC,
    actors: [["a-resident", null], ...cohort.map((id) => [id, null] as const)],
  });
  const state = sample.initialState;
  for (const entity of state.entities as Loose[])
    if (entity.objectId !== "a-resident") entity.lifecycle = { status: "dead" };
  const death = { diedAt: "0", cause: "lifespan" };
  for (const entry of state.lifecycle.entries as Loose[])
    Object.assign(
      entry,
      entry.objectId === "a-resident"
        ? { parentIds: ["d-000"], generation: 1 }
        : { bornAt: "-5000", stageIndex: 2, death },
    );
  if (encounter) {
    state.entities = state.entities.filter((e: Loose) => e.objectId !== "d-126");
    state.wellbeing.entries = state.wellbeing.entries.filter((e: Loose) => e.objectId !== "d-126");
    state.lifecycle.entries = state.lifecycle.entries.filter((e: Loose) => e.objectId !== "d-126");
    state.entities.push({
      objectId: "gate",
      archetypeId: "reference.shelter@1",
      spaceId: "zone",
      pose: state.entities[0].pose,
    });
    const outcome = { playerTo: "gate", residentTo: "gate", memory: "The gate was held." };
    sample.pack.policy.confrontations = [
      {
        id: "gate",
        kind: "standoff",
        playerId: "d-001",
        residentId: "d-002",
        at: "gate",
        tell: "A pause.",
        outcomes: { win: outcome, lose: outcome },
      },
    ];
    state.confrontations = [{ id: "gate", playerId: "d-001", residentId: "d-002", phase: "ready" }];
    state.confrontationMemories = [];
  }
  return lifeWorldFromSample(sample);
}

describe("population over generations", () => {
  it("moves the dead to the lineage at town capacity instead of refusing the birth", async () => {
    const cohort = [
      ...DEAD,
      ...Array.from(
        { length: 12_799 - DEAD.length },
        (_, i) => `older-${String(i).padStart(5, "0")}`,
      ),
    ];
    const start = await atCleanup(false, cohort);
    expect(start.state.lifecycle!.entries.length).toBe(12_800);
    const run = lifeChain(start, "generations", 5000n);
    const state = run.world.state;
    const lifecycle = state.lifecycle!;
    const births = eventsOf(run.events, "lifecycle.born");
    expect(births.map(timeOf)).toEqual([4000n]);

    const lineage = lifecycle.lineage ?? [];
    expect(lineage.map((dead) => dead.objectId)).toEqual(cohort);
    // The living (founder and child) stay under maxPopulation 6.
    expect(lifecycle.entries.map((entry) => entry.death)).toEqual([null, null]);
    expect(deadEntities(state)).toBe(0);

    // The child's links resolve through its parent to the dead grandparent in the lineage.
    const child = payloadOf(births[0]!).childId as string;
    const links = resolveLifecycleLinks(state, child as never)!;
    expect(links.entity?.objectId).toBe(child);
    expect(links.parents.map((parent) => parent.objectId)).toEqual(["a-resident"]);
    const up = resolveLifecycleLinks(state, "a-resident" as never)!;
    expect(up.parents.map((parent) => parent.objectId)).toEqual(["d-000"]);
    const deadLinks = resolveLifecycleLinks(state, "d-000" as never);
    expect(deadLinks?.entity).toBeUndefined();
    expect(deadLinks?.entry.death).toEqual({ diedAt: 0n, cause: "lifespan" });

    const replayed = replayWorldEvents(start.state, run.events as never);
    expect(canonicalSerialize(replayed)).toBe(canonicalSerialize(state));
  });

  it("commits a movement whose passed time crosses the birth that moves the dead to the lineage", async () => {
    const start = await atCleanup();
    const crossing = 4000n;
    const before = lifeChain(start, "generations-before", crossing - 1n).world;
    expect(before.state.lifecycle!.entries.length).toBe(128);
    expect(before.state.lifecycle!.lineage).toBeUndefined();
    expect(deadEntities(before.state)).toBe(127);

    const { template } = before;
    const command = (world: Omit<LifeWorld, "template">, type: string, payload: object) =>
      executeWorldKernel(
        movementInput(
          {
            ...template,
            partition: {
              ...template.partition,
              revision: world.state.revision,
              state: world.state,
            },
            simulationTime: world.state.simulationTime,
            schedules: world.schedules,
            randomState: world.random,
          },
          type,
          { schemaVersion: 1, objectId: "a-resident", ...payload },
          `generations-${type}`,
        ) as never,
        { mode: "test" },
      );
    const pose = before.state.entities.find((entity) => entity.objectId === "a-resident")!.pose;
    const started = command(before, "movement.start", {
      destination: { kind: "pose", pose: { ...pose, coordinates: [500n, 0n] } },
      unitsPerSecond: 1n,
      observeUntil: before.state.simulationTime,
    });
    if (!started.ok) throw new Error(`${started.error.code} ${started.error.path}`);
    const { state: moved, schedules, updatedRandomState: random } = started.result;
    // The interrupt passes world time up to the birth that finds the cleanup threshold reached.
    const outcome = command({ state: moved, schedules, random }, "movement.interrupt", {
      at: crossing,
    });
    // Before movement.scope@5 this was invariant-violated at state.entities: no entity removed.
    expect(outcome.ok ? undefined : outcome.error).toBeUndefined();
    if (!outcome.ok) return;
    const { events, state } = outcome.result;
    expect(eventsOf(events, "movement.interrupted").map(timeOf)).toEqual([crossing]);
    expect(eventsOf(events, "lifecycle.born").map(timeOf)).toEqual([crossing]);
    const lineage = state.lifecycle!.lineage ?? [];
    expect([lineage.length, state.lifecycle!.entries.length]).toEqual([127, 2]);
    expect(deadEntities(state)).toBe(0);
  });
});

it("retains unresolved confrontation participants through a birth at the cleanup threshold and accepts the next advance", async () => {
  const start = await atCleanup(true);
  const born = lifeChain(start, "encounter-birth", 5000n);
  expect(eventsOf(born.events, "lifecycle.born").map(timeOf)).toEqual([4000n]);
  expect(
    born.world.state.entities
      .filter((e) => e.objectId === "d-001" || e.objectId === "d-002")
      .map((e) => e.objectId),
  ).toEqual(["d-001", "d-002"]);
  expect(born.world.state.lifecycle!.lineage!.some((e) => e.objectId === "d-003")).toBe(true);
  const later = lifeChain(born.world, "encounter-later", 6000n);
  expect(later.world.state.simulationTime).toBe(6000n);
  expect(replayWorldEvents(start.state, [...born.events, ...later.events])).toEqual(
    later.world.state,
  );
});

it("takes the same steps to pass time after a birth moved the dead out, whatever is elsewhere", async () => {
  const { world } = lifeChain(await atCleanup(), "generations", 5000n);
  const { pose } = world.state.entities[0]!;
  const counted = [128, 1_280, 12_800].map((size) => {
    const far = Array.from({ length: size }, (_, index) => ({
      objectId: `z-${String(index).padStart(5, "0")}`,
      archetypeId: "reference.shelter@1",
      spaceId: "far",
      pose,
    }));
    const live = LiveWorld.from({
      ...world.state,
      entities: [...world.state.entities, ...far],
    } as unknown as LifeWorld["state"]);
    // Rows are hashed when the fingerprint is read.
    void live.fingerprint;
    const before = live.steps();
    const template = { ...world.template, randomState: world.random };
    const passing = commandInput(
      { template, state: live.current, schedules: world.schedules },
      "world.advance",
      "passing",
      { targetTime: 5001n, maxInputs: 64, maxEvents: 4_096, lazy: true },
    );
    const passed = executeWorldKernel(passing, { mode: "production", live });
    if (!passed.ok) throw new Error(passed.error.path);
    const { events, access } = passed.result;
    expect(events.map((event) => event.type)).toEqual(["time.advanced"]);
    expect(access!.reads.filter(([table]) => table === "lineage")).toHaveLength(DEAD.length);
    void live.fingerprint;
    const after = live.steps();
    return [after.reads - before.reads, after.hashed - before.hashed, after.materialized];
  });
  expect(counted[0]!.slice(1)).toEqual([1, 0]);
  expect(counted).toEqual(counted.map(() => counted[0]));
});
