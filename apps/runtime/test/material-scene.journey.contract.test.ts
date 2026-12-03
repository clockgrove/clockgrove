import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { decodeObserverSceneMessage, decodeSceneProjection } from "@clockgrove/contracts";
import type { WorldBehaviorPolicy } from "@clockgrove/domain";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { REPO_ROOT } from "../../../packages/simulator/cli/repo.js";
import { sceneRoutes } from "../src/observation.js";
import { scenePatchOperations } from "../src/scene-delivery.js";
import {
  decodeScenePresentations,
  SurfaceDecalBudgetRefusedError,
  scenePresentationBindings,
  sceneSurfaces,
} from "../src/scene-presentation.js";

it("projects the installed pack and its routes as facts, and bindings without a look", () => {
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
  // The feed names the family an actor's activity draws; which material it draws is the client's.
  const inputs = decodeScenePresentations(
    JSON.stringify([
      {
        presentation: {
          presentationVersion: 1,
          assetManifestVersion: 2,
          pack: { id: "generated-world", version: "1.0.0" },
          bindings: [base.presentationBindings[0]],
          effects: [],
        },
        drawable: ["keeper-reviewed/walk"],
        activity: {
          families: ["idle"],
          moving: "walk",
          shelter: "shelter",
          arrived: "eat",
          seeking: "sniff",
        },
      },
    ]),
  );
  const keeper = base.entities[0]!;
  const moving = {
    ...keeper,
    pose: { ...keeper.pose, coordinates: keeper.pose.coordinates.map(BigInt) },
    movement: { status: "active" },
  } as never;
  expect(
    scenePresentationBindings(
      { packId: "generated-world" },
      [moving],
      new Set([keeper.objectId]),
      inputs,
    ),
  ).toEqual([{ ...base.presentationBindings[0], animationFamily: "walk" }]);
});

// Issue 267: the runtime reads its own copy of the presentation, so it refuses a decal budget too
// small for the installed pack's marks with the stable code instead of projecting marks to drop.
it("refuses a runtime presentation whose decal budget cannot hold the pack's marks", async () => {
  const reference = `${REPO_ROOT}/worlds/fixture/reference`;
  const runtime = JSON.parse(await readFile(`${reference}/runtime.json`, "utf8"));
  const { policy } = decodeResource(
    await readFile(`${reference}/resources/policies/behavior.json`),
    "behavior.json",
  ) as { policy: WorldBehaviorPolicy };
  const project = (medium: number) => {
    const [entry] = runtime.presentations;
    const presentation = {
      ...entry.presentation,
      surfaces: {
        ...entry.presentation.surfaces,
        decals: { ...entry.presentation.surfaces.decals, medium },
      },
    };
    const inputs = decodeScenePresentations(JSON.stringify([{ ...entry, presentation }]));
    return () =>
      sceneSurfaces(
        { packId: presentation.pack.id },
        policy,
        { simulationTime: 0n, surfaces: undefined } as never,
        [],
        new Set(),
        String,
        inputs,
      );
  };
  expect(project(12)()).toBeUndefined();
  let refused: unknown;
  try {
    project(10)();
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeInstanceOf(SurfaceDecalBudgetRefusedError);
  expect(refused).toMatchObject({
    code: "SURFACE_DECAL_BUDGET_EXCEEDED",
    refusal: { tier: "medium", required: 11, budget: 10 },
  });
});
