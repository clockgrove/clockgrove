// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.5
// test-claim: A bounded lifecycle continuation refuses a re-rolled stream and chains to the
//   unbounded result
import { createWorldState, fixedPoint, ROUTINE_REPERTOIRE_KINDS } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import { canonicalSerialize } from "../src/canonical.js";
import { drawNamedRandomStream } from "../src/random.js";
import { executeWorldKernel } from "../src/world.js";
import { utilitySample, WITH } from "./decisions.scenario.js";
import {
  eventsOf,
  FOUNDERS_SPEC,
  HOUSEHOLD_HORIZON,
  HOUSEHOLD_SPEC,
  type LifeRun,
  type LifeWorld,
  lifeChain,
  lifecycleRandom,
  lifecycleSample,
  lifecycleStreamHash,
  lifeInput,
  lifePairHash,
  lifeWorld,
  lifeWorldFromSample,
  payloadOf,
} from "./lifecycle.scenario.js";
import { movementInput, startPayload } from "./spatial.scenario.js";

const execute = (input: Parameters<typeof executeWorldKernel>[0]) =>
  executeWorldKernel(input, { mode: "test" });

/** A stopped call that moved the lifecycle stream, and the real continuation input after it. */
async function movedFixture() {
  const world = await lifeWorld(HOUSEHOLD_SPEC);
  const run = lifeChain(world, "ident", HOUSEHOLD_HORIZON, 8, 32);
  const index = run.calls.findIndex(
    (call) =>
      call.outcome.ok &&
      !call.outcome.result.complete &&
      canonicalSerialize(call.outcome.result.updatedRandomState.lifecycle) !==
        canonicalSerialize(call.input.randomState.lifecycle),
  );
  expect(index).toBeGreaterThanOrEqual(0);
  return { stopped: run.calls[index]!, next: run.calls[index + 1]!.input };
}

function expectContinuationRefused(outcome: ReturnType<typeof executeWorldKernel>) {
  expect(outcome.ok).toBe(false);
  if (!outcome.ok)
    expect(outcome.error).toMatchObject({ code: "invalid-input", path: "continuation" });
}

describe("bounded continuation", () => {
  it("refuses a continuation whose lifecycle stream was re-rolled or drawn ahead", async () => {
    const { stopped, next } = await movedFixture();
    const preCall = stopped.input.randomState.lifecycle;
    expect(preCall).toBeDefined();
    expectContinuationRefused(
      execute({ ...next, randomState: { ...next.randomState, lifecycle: preCall! } }),
    );
    const ahead = drawNamedRandomStream(next.randomState, "lifecycle").randomState;
    expectContinuationRefused(execute({ ...next, randomState: ahead }));
    expect(execute(next).ok).toBe(true);
  });

  it("chains under a tight budget to the single unbounded call, with each child born once", async () => {
    const world = await lifeWorld(HOUSEHOLD_SPEC);
    const single = lifeChain(world, "household", HOUSEHOLD_HORIZON);
    const chained = lifeChain(world, "household", HOUSEHOLD_HORIZON, 8, 32);
    const stopped = (run: LifeRun) =>
      run.calls.filter((call) => call.outcome.ok && !call.outcome.result.complete);
    expect(stopped(chained).length).toBeGreaterThan(0);
    expect(await lifePairHash(chained)).toBe(await lifePairHash(single));
    expect(await lifecycleStreamHash(chained)).toBe(await lifecycleStreamHash(single));
    const ids = eventsOf(chained.events, "lifecycle.born").map(
      (event) => payloadOf(event).childId as string,
    );
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

it("commits dispatched routine horizons without leaking future lifecycle draws across continuations", async () => {
  for (const shared of ["none", "choice", "timing"] as const) {
    const world = await checkpointWorld(false, "1000", shared, 500);
    const single = lifeChain(world, "routines-life", 4000n);
    const chained = lifeChain(world, "routines-life", 4000n, 1);
    expect(chained.calls.length).toBeGreaterThan(1);
    const conceived = (run: LifeRun) =>
      eventsOf(run.events, "lifecycle.conceived").map((event) => event.simulationTime);
    expect(conceived(chained)).toEqual(conceived(single));
    if (shared === "none") expect(conceived(single)).toEqual([4000n]);
    expect(canonicalSerialize(chained.world.random)).toBe(canonicalSerialize(single.world.random));
    expect(canonicalSerialize(chained.world.schedules)).toBe(
      canonicalSerialize(single.world.schedules),
    );
    expect(canonicalSerialize(chained.drafts)).toBe(canonicalSerialize(single.drafts));
    expect(await lifePairHash(chained)).toBe(await lifePairHash(single));
  }
});

async function checkpointWorld(
  water = false,
  durationMs = "500",
  shared: "none" | "choice" | "timing" = "none",
  conceptionChance = FOUNDERS_SPEC.lifecycle.conceptionChance,
) {
  const sample = lifecycleSample({
    ...FOUNDERS_SPEC,
    hungerPerInterval: 0,
    lifecycle: { ...FOUNDERS_SPEC.lifecycle, conceptionChance },
  });
  sample.pack.policy.utility = {
    ...utilitySample(WITH({})).pack.policy.utility,
    repertoire: {
      schemaVersion: 1,
      choiceStream: shared === "choice" ? "lifecycle" : "routine-choice",
      timingStream: shared === "timing" ? "lifecycle" : "routine-time",
      timingJitterMs: "0",
      routines: ROUTINE_REPERTOIRE_KINDS.map((kind) => ({
        kind,
        weight: kind === "rest" ? 10000 : 1,
        durationMs,
      })),
    },
  };
  if (water) {
    sample.initialState.entities.push({
      objectId: "tank",
      archetypeId: "reference.weather@1",
      pose: sample.initialState.entities[0].pose,
      spaceId: "zone",
      resource: { kind: "water", quantity: 1 },
    });
    sample.pack.policy.ecology = {
      schemaVersion: 1,
      plants: [],
      perishables: [],
      waterHolders: [{ objectId: "tank", capacity: 1, catchment: 0, evaporationPerHour: 0 }],
    };
    sample.initialState.ecology = {
      plants: [],
      perishables: [],
      waterHolders: [
        {
          objectId: "tank",
          collectionRemainder: "0",
          evaporationRemainder: "0",
          integratedAt: "0",
        },
      ],
    };
  }
  return lifeWorldFromSample(
    sample,
    lifecycleRandom(["behavior", "weather", "lifecycle", "routine-choice", "routine-time"]),
  );
}

it("settles water atomically at unchanged routine checkpoints under bounded continuation", async () => {
  const world = await checkpointWorld(true);
  const single = lifeChain(world, "water-checkpoint", 800n);
  const chained = lifeChain(world, "water-checkpoint", 800n, 1);
  expect(chained.calls.length).toBeGreaterThan(1);
  const times = chained.calls.flatMap(({ outcome }) => {
    if (!outcome.ok) return [];
    const state = outcome.result.state;
    expect(state.ecology!.waterHolders![0]!.integratedAt).toBe(state.simulationTime);
    return [state.simulationTime];
  });
  expect(times).toContain(500n);
  expect(await lifePairHash(chained)).toBe(await lifePairHash(single));
  expect(canonicalSerialize(chained.world.random)).toBe(canonicalSerialize(single.world.random));
  const checkpoint = chained.events.filter((event) => event.simulationTime === 500n);
  expect(checkpoint.map((event) => event.type)).toEqual(["resource.weather-integrated"]);
});

it("keeps movement authority when another actor reselects a routine during passed time", async () => {
  const settled = lifeChain(await checkpointWorld(), "initial-rest", 0n).world;
  const actor = settled.state.entities[0]!;
  const world = {
    ...settled,
    state: createWorldState({
      ...settled.state,
      entities: [
        ...settled.state.entities,
        {
          objectId: "carrier" as typeof actor.objectId,
          archetypeId: "reference.weather@1",
          pose: actor.pose,
          spaceId: actor.spaceId,
        },
      ],
    }),
  };
  const destination = { ...actor.pose, coordinates: [fixedPoint(500n), fixedPoint(0n)] as const };
  const travel = { unitsPerSecond: 1n, observeUntil: 0n };
  const payload = startPayload("carrier", { kind: "pose", pose: destination }, travel);
  const start = movementInput(lifeInput(world, "start", 0n), "movement.start", payload, "start");
  const started = execute(start);
  expect(started.ok ? undefined : started.error).toBeUndefined();
  if (!started.ok) return;
  const moved = {
    ...world,
    state: started.result.state,
    schedules: started.result.schedules,
    random: started.result.updatedRandomState,
  };
  for (const at of [400n, 600n]) {
    const id = `interrupt-${at}`;
    const input = lifeInput(moved, id, at);
    const interrupt = { schemaVersion: 1, objectId: "carrier", at };
    const outcome = execute(movementInput(input, "movement.interrupt", interrupt, id));
    expect(outcome.ok ? undefined : outcome.error).toBeUndefined();
    if (!outcome.ok) continue;
    expect(
      eventsOf(outcome.result.events, "movement.interrupted").map((event) => event.simulationTime),
    ).toEqual([at]);
    expect(eventsOf(outcome.result.events, "time.advanced")).toEqual([]);
    if (at === 600n)
      expect(
        outcome.result.decisionDrafts.some(
          (draft) =>
            draft.kind === "routine" &&
            draft.decision.objectId === "b-resident" &&
            draft.decision.simulationTime === 500n,
        ),
      ).toBe(true);
  }
});

it("refuses repertoire deadline overflow precisely and preserves non-repertoire handler failures", async () => {
  const maximum = 9223372036854775807n;
  const world = await checkpointWorld(false, String(maximum));
  const initial = execute(lifeInput(world, "maximum-at-zero", 0n));
  const deadlines = initial.ok ? initial.result.schedules.map((item) => item.dueAt) : initial.error;
  expect(deadlines).toEqual([maximum, maximum]);
  const at500 = (source: LifeWorld, firstAt = 500n) => {
    const schedules = source.schedules.map((item, index) => ({
      ...item,
      dueAt: (index === 0 ? firstAt : 500n) as typeof item.dueAt,
    }));
    return execute(lifeInput({ ...source, schedules }, "overflow-at-500", 500n));
  };
  for (const firstAt of [500n, 0n]) {
    expect(at500(world, firstAt)).toMatchObject({
      ok: false,
      error: { code: "precondition-failed", path: `schedules[${firstAt === 0n ? 1 : 0}].dueAt` },
    });
  }
  for (const utility of [false, true]) {
    const sample = lifecycleSample(FOUNDERS_SPEC);
    sample.pack.policy.decisionIntervalMs = String(maximum);
    if (utility) sample.pack.policy.utility = utilitySample(WITH({})).pack.policy.utility;
    expect(at500(await lifeWorldFromSample(sample))).toMatchObject({
      ok: false,
      error: { code: "handler-failed", path: "handler" },
    });
  }
});
