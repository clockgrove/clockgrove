import { createWorldState, fixedPoint, parseAnchorGraph } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { executeWorldKernel } from "../src/world.js";
import {
  anchorGraph,
  movementInput,
  movementOf,
  mover,
  spatialFixture,
  startPayload,
  toAnchor,
} from "./spatial.scenario.js";

it("takes the other anchor path when a walking edge touches a blocking object", async () => {
  const base = await spatialFixture([
    mover("mover", [0n, 0n]),
    mover("rock", [2000n, 500n], { blockingRadius: fixedPoint(500n) }),
  ]);
  const outcome = executeWorldKernel(
    movementInput(base, "movement.start", startPayload("mover", toAnchor("fence-gap"))),
    { mode: "test" },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  const movement = movementOf(outcome.result.state, "mover");
  expect(movement?.anchorPath).toEqual(["den-mouth", "tree-base", "fence-gap"]);
  expect(movement?.segment.waypoints).toEqual([
    [0n, 0n],
    [0n, 6000n],
    [4000n, 6000n],
  ]);
});

it("detours between the endpoints of the only authored walking edge", async () => {
  const base = await spatialFixture([
    mover("mover", [0n, 0n]),
    mover("rock", [2000n, 0n], { blockingRadius: fixedPoint(500n) }),
  ]);
  const graph = anchorGraph();
  const state = createWorldState({
    ...base.partition.state,
    anchorGraphs: [parseAnchorGraph({ ...graph, edges: graph.edges.slice(0, 1) })],
  });
  const outcome = executeWorldKernel(
    movementInput(
      { ...base, partition: { ...base.partition, state } },
      "movement.start",
      startPayload("mover", toAnchor("porch-step")),
    ),
    { mode: "test" },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  const movement = movementOf(outcome.result.state, "mover");
  expect(movement?.anchorPath).toEqual(["den-mouth", "porch-step"]);
  expect(movement?.segment.waypoints).toEqual([
    [0n, 0n],
    [1499n, -501n],
    [2501n, -501n],
    [4000n, 0n],
  ]);
});
