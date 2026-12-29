// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: Fatal place exposure settles health death at the boundary, even across continuations.
import { reduceWorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import {
  FOUNDERS_SPEC,
  type LifeWorld,
  lifeChain,
  lifecycleSample,
  lifeWorld,
  lifeWorldFromSample,
} from "./lifecycle.scenario.js";

function withDanger(initial: LifeWorld, fatalAfterMs = 500): LifeWorld {
  const spaceId = initial.state.entities.find((e) => e.objectId === "a-resident")!.spaceId;
  const map = {
    entrySpaceId: spaceId,
    spaces: [],
    entities: [],
    spaceDefinitions: [],
    playerNeeds: {
      dangers: [
        { spaceId, residents: true, warnings: [{ afterMs: 200, text: "Run!" }], fatalAfterMs },
      ],
    },
  };
  return { ...initial, template: { ...initial.template, search: { map } } };
}

it("settles a delayed warning and both lifecycle deaths within one advance", async () => {
  const start = withDanger(await lifeWorld(FOUNDERS_SPEC));
  const run = lifeChain(start, "danger", 800n, 32, 12);
  expect(run.calls.length).toBeGreaterThan(1);
  expect(
    run.events
      .filter((e) => e.type === "wellbeing.integrated" && e.payload.dangerWarning)
      .map((e) => e.simulationTime),
  ).toEqual([200n, 200n]);
  expect(run.events.filter((e) => e.type === "lifecycle.died")).toMatchObject(
    ["a-resident", "b-resident"].map((objectId) => ({
      simulationTime: 500n,
      payload: { objectId, cause: "health", health: 0 },
    })),
  );
  expect(run.world.state.wellbeing?.entries.map((e) => e.health)).toEqual([0, 0]);
});

it("settles a shortened fatal deadline at the current clock", async () => {
  const start = withDanger(await lifeWorld(FOUNDERS_SPEC));
  const warned = lifeChain(start, "warn", 300n);
  const run = lifeChain(withDanger(warned.world, 250), "shorten", 600n);
  expect(
    run.events.filter((e) => e.type === "lifecycle.died").map((e) => e.simulationTime),
  ).toEqual([300n, 300n]);
  expect(run.world.state.simulationTime).toBe(600n);
});

it("starts a fresh stay after an authored move out and back at the same instant", async () => {
  const sample = lifecycleSample(FOUNDERS_SPEC);
  for (const spaceId of ["zone", "safe"]) {
    sample.initialState.entities.push({
      objectId: "shelter-" + spaceId,
      archetypeId: "reference.shelter@1",
      spaceId,
      pose: sample.initialState.entities[0].pose,
      shelter: { rainProtection: 0 },
    });
  }
  const start = withDanger(await lifeWorldFromSample(sample));
  const { world, events } = lifeChain(start, "warn", 300n);
  let state = world.state;
  const objectId = state.entities.find((e) => e.objectId === "a-resident")!.objectId;
  for (const id of ["shelter-safe", "shelter-zone"]) {
    const destination = state.entities.find((e) => e.objectId === id)!;
    state = reduceWorldEvent(state, {
      ...events.at(-1)!,
      simulationTime: state.simulationTime,
      schemaVersion: 1,
      type: "entity.relocated",
      payload: {
        objectId,
        toSpaceId: destination.spaceId,
        toLocationId: destination.objectId,
        occupancy: null,
      },
    });
  }
  const run = lifeChain({ ...world, state }, "return", 900n);
  expect(
    run.events.filter((e) => e.type === "wellbeing.integrated" && e.payload.dangerWarning),
  ).toMatchObject([{ simulationTime: 500n, payload: { objectId, dangerWarning: "Run!" } }]);
  expect(run.events.filter((e) => e.type === "lifecycle.died")).toMatchObject([
    { simulationTime: 500n, payload: { objectId: "b-resident" } },
    { simulationTime: 800n, payload: { objectId } },
  ]);
});
