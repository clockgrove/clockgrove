import { readFileSync } from "node:fs";
import { decodeObserverSceneMessage, decodeSceneProjection } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { sceneActivities, sceneRoutes } from "../src/observation.js";
import { scenePatchOperations } from "../src/scene-delivery.js";

it("projects the installed pack and its routes as facts", () => {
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
  const base = envelope.payload;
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
    selectedAction?: { kind: string; targetObjectId?: string },
  ) =>
    ({ objectId, pose: at, ...(selectedAction === undefined ? {} : { selectedAction }) }) as never;
  const entities = [
    entity("arrived", pose(2n, 3n), { kind: "seek-food", targetObjectId: "pantry" }),
    entity("short", pose(2n, 2n), { kind: "seek-food", targetObjectId: "pantry" }),
    entity("seeks-hidden", pose(5n, 5n), { kind: "seek-water", targetObjectId: "well" }),
    entity("unprojected", pose(2n, 3n), { kind: "seek-food", targetObjectId: "pantry" }),
    entity("stays", pose(0n, 0n), { kind: "stay" }),
    entity("idle", pose(1n, 1n)),
    entity("pantry", pose(2n, 3n)),
    entity("well", pose(5n, 5n)),
  ];
  const projected = new Set(["arrived", "short", "seeks-hidden", "stays", "idle", "pantry"]);
  expect(sceneActivities(entities, projected as never)).toEqual([
    { objectId: "arrived", action: "seek-food", atTarget: true },
    { objectId: "short", action: "seek-food" },
    { objectId: "seeks-hidden", action: "seek-water", atTarget: true },
    { objectId: "stays", action: "stay" },
  ]);
});
