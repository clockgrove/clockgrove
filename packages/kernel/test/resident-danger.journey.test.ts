// test-tier: 0
// test-seconds: 0.2
// test-claim: Fatal place exposure settles health death at the boundary, even across continuations.
import { expect, it } from "vitest";
import { FOUNDERS_SPEC, lifeChain, lifeWorld } from "./lifecycle.scenario.js";

it("settles a delayed warning and both lifecycle deaths within one advance", async () => {
  const initial = await lifeWorld(FOUNDERS_SPEC);
  const spaceId = initial.state.entities.find((e) => e.objectId === "a-resident")!.spaceId;
  const map = {
    entrySpaceId: spaceId,
    spaces: [],
    entities: [],
    spaceDefinitions: [],
    playerNeeds: {
      dangers: [
        { spaceId, residents: true, warnings: [{ afterMs: 200, text: "Run!" }], fatalAfterMs: 500 },
      ],
    },
  };
  const start = { ...initial, template: { ...initial.template, search: { map } } };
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
