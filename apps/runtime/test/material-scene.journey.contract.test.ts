// test-tier: 0
// test-seconds: 0
// test-claim: Projects the installed pack and its routes as facts

import { readFileSync } from "node:fs";
import { decodeObserverSceneMessage, decodeSceneProjection } from "@clockgrove/contracts";
import { livingPhysics, type PhysicsState } from "@clockgrove/domain";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { installedAuthoringDefinitions } from "../src/authoring-catalog.js";
import { livingSceneOf, sceneActivities, sceneRoutes } from "../src/observation.js";
import { scenePatchOperations } from "../src/scene-delivery.js";

function snapshot() {
  const envelope = decodeObserverSceneMessage(
    JSON.parse(
      readFileSync(
        new URL(
          "../../../packages/contracts/test/fixtures/realtime-projection/snapshot.golden.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );
  if (envelope.type !== "snapshot") throw new Error("expected snapshot");
  return envelope.payload;
}

it("carries physics only for visible physical entities through the scene wire", () => {
  const base = snapshot();
  const frame = base.frames[0]!;
  const keeper = base.entities[0]!;
  const pose = { ...keeper.pose, coordinates: keeper.pose.coordinates.map(BigInt) };
  const physics = {
    movable: true,
    mass: 250,
    material: "stone",
    shape: "sphere",
    breakable: false,
  };
  const rock = { objectId: "rock", archetypeId: "rock", pose, spaceId: base.spaceId, physics };
  const scene = livingSceneOf(base, {
    revision: base.revision,
    simulationTime: base.simulationTime,
    weather: base.weather,
    spatialFrames: [
      {
        ...frame,
        origin: frame.origin.map(BigInt),
        gravity: { ...frame.gravity, vector: frame.gravity.vector.map(BigInt) },
      },
    ],
    entities: [
      { ...keeper, spaceId: base.spaceId, pose },
      rock,
      { ...rock, objectId: "hidden", spaceId: "elsewhere" },
    ],
  } as never);
  const { entities } = decodeSceneProjection({
    ...base,
    entities: JSON.parse(JSON.stringify(scene.entities)),
  });
  expect(entities.map((entity) => entity.objectId)).toEqual(["keeper", "rock"]);
  expect(entities[0]).not.toHaveProperty("physics");
  expect(entities[1]?.physics).toStrictEqual({
    movable: true,
    mass: 250,
    material: "stone",
    shape: "sphere",
    breakable: false,
    friction: 0.6,
    restitution: 0.15,
  });
  expect(() =>
    decodeSceneProjection({
      ...base,
      entities: [keeper, { ...entities[1], physics: { ...entities[1]?.physics, mass: 0 } }],
    }),
  ).toThrow("projection.entities/1/physics/mass: invalid scene wire value");
});

it("projects the installed pack and its routes as facts", () => {
  const base = snapshot();
  const frame = base.frames[0]!;
  const graph = (frameVersion: number, anchors: [string, bigint[]][], edges: [string, string][]) =>
    ({
      graphId: `graph-${frameVersion}`,
      frameId: frame.frameId,
      frameVersion,
      anchors: anchors.map(([anchorId, coordinates]) => ({ anchorId, coordinates })),
      edges: edges.map(([from, to]) => ({ from, to })),
    }) as never;
  // Only a projected frame version's edges whose two anchors exist, in graph then edge order.
  const routes = sceneRoutes(
    {
      anchorGraphs: [
        graph(2, [["a", [0n, 0n]]], [["a", "a"]]),
        graph(
          1,
          [
            ["a", [-3n, 4n]],
            ["b", [6n, 6n]],
          ],
          [
            ["a", "b"],
            ["b", "gone"],
            ["b", "a"],
          ],
        ),
      ],
    },
    base.frames,
  );
  expect(routes).toEqual([
    { frameId: frame.frameId, frameVersion: 1, from: ["-3", "4"], to: ["6", "6"] },
    { frameId: frame.frameId, frameVersion: 1, from: ["6", "6"], to: ["-3", "4"] },
  ]);
  const scene = decodeSceneProjection({ ...base, routes });
  expect(scene.pack).toEqual({ id: "clockgrove.fixture-hall", version: "1.0.0" });
  expect(scenePatchOperations(scene).filter((op) => /^set_(pack|routes)$/u.test(op.op))).toEqual([
    { op: "set_pack", pack: scene.pack },
    { op: "set_routes", routes },
  ]);
  const { routes: _routes, ...withoutRoutes } = scene;
  expect(
    scenePatchOperations({ ...withoutRoutes, revision: scene.revision + 1n }, scene).find(
      (op) => op.op === "set_routes",
    ),
  ).toEqual({ op: "set_routes", routes: [] });
  // Activities are facts the feed carries whole, like movements: set while any is held or was.
  const { activities: _activities, ...idle } = scene;
  const activities = [{ objectId: "keeper", action: "seek-food", atTarget: true as const }];
  const active = decodeSceneProjection({ ...idle, activities });
  const activityOps = (next: typeof scene, previous?: typeof scene) =>
    scenePatchOperations(next, previous).filter((op) => op.op === "set_activities");
  expect(activityOps(idle)).toEqual([]);
  expect(activityOps(active)).toEqual([{ op: "set_activities", activities }]);
  expect(activityOps({ ...idle, revision: active.revision + 1n }, active)).toEqual([
    { op: "set_activities", activities: [] },
  ]);
});

it("tells each projected actor's activity and whether it stands on its target's pose", () => {
  const pose = (...coordinates: bigint[]) => ({ frameId: "hall", frameVersion: 1, coordinates });
  const entity = (
    objectId: string,
    at: ReturnType<typeof pose>,
    selectedAction?: { kind: string; targetObjectId?: string; words?: string },
  ) =>
    ({ objectId, pose: at, ...(selectedAction === undefined ? {} : { selectedAction }) }) as never;
  const entities = [
    entity("arrived", pose(2n, 3n), { kind: "seek-food", targetObjectId: "pantry" }),
    entity("short", pose(2n, 2n), { kind: "seek-food", targetObjectId: "pantry" }),
    entity("seeks-hidden", pose(5n, 5n), { kind: "seek-water", targetObjectId: "well" }),
    entity("unprojected", pose(2n, 3n), { kind: "seek-food", targetObjectId: "pantry" }),
    entity("stays", pose(0n, 0n), { kind: "stay" }),
    entity("baker", pose(2n, 3n), {
      kind: "open-shop",
      words: "raising the shutters",
      targetObjectId: "pantry",
    }),
    entity("hidden-task", pose(5n, 5n), {
      kind: "draw",
      words: "filling a jug",
      targetObjectId: "well",
    }),
    {
      objectId: "walking",
      pose: pose(1n, 1n),
      movement: { status: "active" },
      selectedAction: {
        kind: "open-shop",
        words: "raising the shutters",
        targetObjectId: "pantry",
      },
    } as never,
    entity("idle", pose(1n, 1n)),
    entity("pantry", pose(2n, 3n)),
    entity("well", pose(5n, 5n)),
  ];
  const projected = new Set([
    "arrived",
    "short",
    "seeks-hidden",
    "stays",
    "idle",
    "pantry",
    "baker",
    "hidden-task",
    "walking",
  ]);
  expect(sceneActivities(entities, projected as never)).toEqual([
    { objectId: "arrived", action: "seek-food", atTarget: true },
    { objectId: "short", action: "seek-food" },
    { objectId: "seeks-hidden", action: "seek-water", atTarget: true },
    { objectId: "stays", action: "stay" },
    { objectId: "baker", action: "open-shop", words: "raising the shutters", atTarget: true },
  ]);
});

it("reinstalls archetypes and traits with the built pack's recorded material classes", () => {
  const physics = (material: string) => ({
    "clockgrove.physics": {
      type: "clockgrove.physics",
      version: 1,
      state: { movable: true, mass: 5, material, shape: "box", breakable: false },
    },
  });
  const resource = (kind: string, id: string, document: unknown) => ({
    kind,
    id,
    version: 1,
    path: `${kind}/${id}.json`,
    content: encodeResource(document),
  });
  const installed = {
    resources: [
      resource("archetypes", "unit.floe", {
        id: "unit.floe",
        version: 1,
        traits: [],
        components: physics("icy pond surface"),
      }),
      resource("traits", "unit.ball", {
        id: "unit.ball",
        version: 1,
        traits: [],
        components: physics("rubber-coated iron"),
      }),
    ],
    authoringDeclarations: {
      assets: [],
      components: [],
      materialClasses: [
        { material: "icy pond surface", class: "ice", classified: true },
        { material: "rubber-coated iron", class: "rubber", classified: true },
      ],
    },
  };
  const { archetypes, traits } = installedAuthoringDefinitions(
    installed as never,
    { assets: [], componentTypes: [], relationshipKinds: [] },
    "unit.space",
  );
  const surface = (definition: { components: Record<string, unknown> }) => {
    const state = (definition.components["clockgrove.physics"] as { state: PhysicsState }).state;
    const { friction, restitution } = livingPhysics(state);
    return [state.surface, friction, restitution];
  };
  expect([...archetypes, ...traits].map(surface)).toEqual([
    ["ice", 0.03, 0.1],
    ["rubber", 0.9, 0.8],
  ]);
});
