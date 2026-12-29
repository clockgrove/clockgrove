// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.1
// test-claim: An anchor route prefers clear walking edges and detours when the only edge crosses a
//   blocker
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
  toPose,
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

it("routes around an obstructed open portal and refuses direct traversal", async () => {
  const base = await spatialFixture([
    mover("mover", [0n, 0n]),
    mover("rock", [4000n, 3000n], { blockingRadius: fixedPoint(500n) }),
    mover("gate", [0n, 0n], {
      portal: {
        status: "open",
        endpoints: [
          { kind: "anchor", anchorId: "den-mouth" },
          { kind: "anchor", anchorId: "garden-edge" },
        ],
      },
    }),
  ]);
  const route = executeWorldKernel(
    movementInput(base, "movement.start", startPayload("mover", toAnchor("garden-edge"))),
    { mode: "test" },
  );
  if (!route.ok) throw new Error(JSON.stringify(route.error));
  expect(movementOf(route.result.state, "mover")?.anchorPath).toEqual([
    "den-mouth",
    "porch-step",
    "trash-front",
    "garden-edge",
  ]);
  const direct = executeWorldKernel(
    movementInput(base, "portal.use", {
      schemaVersion: 1,
      objectId: "mover",
      portalId: "gate",
      unitsPerSecond: fixedPoint(2000n),
    }),
    { mode: "test" },
  );
  expect(direct).toMatchObject({
    ok: false,
    error: { path: "payload.portalId", check: "portal.reachable@1" },
  });
});

it.each([
  [2000n, 500n],
  [2n, 0n],
])("avoids a floored boundary at x=%s", async (x, radius) => {
  const base = await spatialFixture([
    mover("mover", [0n, 0n]),
    mover("rock", [x, -radius], { blockingRadius: fixedPoint(radius) }),
  ]);
  const route = executeWorldKernel(
    movementInput(
      base,
      "movement.start",
      startPayload("mover", toPose(2n * x, 1n), {
        unitsPerSecond: fixedPoint(radius ? 2000n : 4n),
      }),
    ),
    { mode: "test" },
  );
  if (!route.ok) throw new Error(JSON.stringify(route.error));
  expect(movementOf(route.result.state, "mover")?.segment.waypoints).toEqual([
    [0n, 0n],
    [x - radius - 1n, 1n],
    [2n * x, 1n],
  ]);
});

it("samples a moving blocker at the replan time", async () => {
  let base = await spatialFixture([
    mover("mover", [0n, 0n]),
    mover("rock", [2000n, -2000n], { blockingRadius: fixedPoint(0n) }),
  ]);
  const now = base.simulationTime;
  for (const [id, goal] of [
    ["rock", toPose(2000n, 2000n)],
    ["mover", toPose(0n, 6000n)],
  ] as const) {
    const start = executeWorldKernel(
      movementInput(base, "movement.start", startPayload(id, goal, { observeUntil: now }), id),
      { mode: "test" },
    );
    if (!start.ok) throw new Error(JSON.stringify(start.error));
    const { state } = start.result;
    base = { ...base, partition: { ...base.partition, state, revision: state.revision } };
  }
  const replan = executeWorldKernel(
    movementInput(base, "movement.replan", {
      ...startPayload("mover", toPose(2000n, 0n)),
      at: now + 1000n,
    }),
    { mode: "test" },
  );
  expect(replan).toMatchObject({
    ok: false,
    error: { path: "payload.destination", check: "movement.route@1" },
  });
});

it("reaches a goal just outside a disk on a monotone final leg", async () => {
  const base = await spatialFixture([
    mover("mover", [-1000n, -1000n]),
    mover("rock", [0n, 0n], { blockingRadius: fixedPoint(500n) }),
  ]);
  const outcome = executeWorldKernel(
    movementInput(base, "movement.start", startPayload("mover", toPose(354n, 354n))),
    { mode: "test" },
  );
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
  expect(movementOf(outcome.result.state, "mover")?.segment.waypoints).toEqual([
    [-1000n, -1000n],
    [-501n, 501n],
    [501n, 501n],
    [354n, 354n],
  ]);
});

it("keeps detours and replans on the near side of a closed gate", async () => {
  const base = await spatialFixture([
    mover("mover", [0n, 0n]),
    mover("rock", [2000n, 0n], { blockingRadius: fixedPoint(500n) }),
    mover("gate", [0n, 0n], {
      portal: {
        status: "closed",
        endpoints: [
          { kind: "anchor", anchorId: "den-mouth" },
          { kind: "anchor", anchorId: "garden-edge" },
        ],
      },
    }),
  ]);
  const graph = anchorGraph();
  const state = createWorldState({
    ...base.partition.state,
    anchorGraphs: [
      parseAnchorGraph({
        ...graph,
        anchors: graph.anchors.map((anchor) =>
          anchor.anchorId === "garden-edge" ? { ...anchor, coordinates: [1499n, -501n] } : anchor,
        ),
        edges: graph.edges.slice(0, 1),
      }),
    ],
  });
  const now = base.simulationTime;
  const start = executeWorldKernel(
    movementInput(
      { ...base, partition: { ...base.partition, state } },
      "movement.start",
      startPayload("mover", toAnchor("porch-step"), { observeUntil: now }),
      "walk",
    ),
    { mode: "test" },
  );
  if (!start.ok) throw new Error(JSON.stringify(start.error));
  const moving = start.result.state;
  expect(movementOf(moving, "mover")?.segment.waypoints).toEqual([
    [0n, 0n],
    [1499n, 501n],
    [2501n, 501n],
    [4000n, 0n],
  ]);
  const replan = (current: typeof moving, destination: unknown, at: bigint) =>
    executeWorldKernel(
      movementInput(
        { ...base, partition: { ...base.partition, state: current, revision: current.revision } },
        "movement.replan",
        { ...startPayload("mover", destination, { observeUntil: at }), at },
        `replan-${at}`,
      ),
      { mode: "test" },
    );
  const refused = {
    ok: false,
    error: { path: "payload.destination", check: "movement.route@1" },
  };
  const corner = now + 790n;
  expect(replan(moving, toAnchor("garden-edge"), corner)).toMatchObject(refused);
  expect(replan(moving, toPose(1499n, -501n), corner)).toMatchObject(refused);
  const replacement = replan(moving, toAnchor("porch-step"), corner);
  if (!replacement.ok) throw new Error(JSON.stringify(replacement.error));
  expect(replan(replacement.result.state, toAnchor("garden-edge"), corner + 1n)).toMatchObject(
    refused,
  );

  const otherGraph = parseAnchorGraph({
    ...graph,
    graphId: "neighbor",
    anchors: [{ anchorId: "beside-garden", coordinates: [1498n, -501n] }],
    edges: [],
  });
  const shared = createWorldState({ ...state, anchorGraphs: [...state.anchorGraphs!, otherGraph] });
  const otherWalk = executeWorldKernel(
    movementInput(
      { ...base, partition: { ...base.partition, state: shared } },
      "movement.start",
      startPayload("mover", toAnchor("beside-garden"), { observeUntil: now }),
      "walk-neighbor",
    ),
    { mode: "test" },
  );
  if (!otherWalk.ok) throw new Error(JSON.stringify(otherWalk.error));
  expect(replan(otherWalk.result.state, toAnchor("garden-edge"), now)).toMatchObject(refused);
  expect(replan(otherWalk.result.state, toAnchor("garden-edge"), now + 700n)).toMatchObject(
    refused,
  );
});
