import { decodeScenePatch, type SceneProjection } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { applyScenePatch } from "../src/scene-patch.js";
import { snapshot } from "./convergence-fixture.js";

const projection = snapshot.payload;
/** One contiguous patch, encoded as the runtime sends it, decoded and applied. */
const step = (from: SceneProjection, operations: unknown[]) =>
  applyScenePatch(
    from,
    decodeScenePatch({
      fromRevision: from.revision,
      toRevision: from.revision + 1n,
      sourceEventIds: [],
      audienceHash: from.audienceHash,
      operations: operations.map((operation) =>
        JSON.parse(
          JSON.stringify(operation, (_key, value) =>
            typeof value === "bigint" ? value.toString() : value,
          ),
        ),
      ),
    }),
  );
/** Removes the fixture's keeper with everything that names it. */
const removeKeeper = [
  { op: "remove_entity", objectId: "keeper" },
  ...projection.interactions.map((interaction) => ({
    op: "remove_interaction",
    objectId: interaction.entityId,
  })),
];

it("sets the pack, sets and clears routes, and removes an entity with its interactions", () => {
  const pack = { id: "clockgrove.fixture-hall", version: "2.0.0" };
  const routes = [{ frameId: "hall-frame", frameVersion: 1, from: ["0", "0"], to: ["4", "2"] }];
  const routed = step(projection, [
    { op: "set_pack", pack },
    { op: "set_routes", routes },
  ]);
  expect([routed.revision, routed.pack, routed.routes]).toEqual([
    projection.revision + 1n,
    pack,
    routes,
  ]);
  expect(step(routed, [{ op: "set_routes", routes: [] }])).not.toHaveProperty("routes");
  const left = step(projection, removeKeeper);
  expect([left.entities, left.interactions]).toEqual([[], []]);
  // An entity that is not projected cannot keep an interaction: the whole state is validated.
  expect(() => step(projection, [{ op: "remove_entity", objectId: "keeper" }])).toThrow();
});

it("sets activities whole and keeps them to projected actors", () => {
  const activities = [
    { objectId: "keeper", action: "tend", words: "checking the reactor", atTarget: true },
  ];
  const busy = step(projection, [{ op: "set_activities", activities }]);
  expect(busy.activities).toEqual(activities);
  // The keeper leaves: its activity goes with it, and an empty list leaves the field out.
  expect(step(busy, removeKeeper)).not.toHaveProperty("activities");
  expect(step(busy, [{ op: "set_activities", activities: [] }])).not.toHaveProperty("activities");
});

// Issue 267: a scratch reaches an open scene as `set_surfaces`; the client replaces the surfaces
// whole, drops a zone whose host object left the scene and stops naming a marker that left it in its marks.
it("applies set_surfaces patches and keeps surfaces to the projected scene", () => {
  const mark = { actorId: "keeper", at: 5n, intensity: 10000, point: { u: 3000, v: 7000 } };
  const zone = {
    channels: [{ channel: "wear", value: 300, max: 1000, bands: ["scratched"] }],
    markCapacity: 12,
    marks: [mark],
  };
  const surfaces = {
    hold: { rainIntensity: 0, until: 60_000n },
    zones: [
      {
        ...zone,
        zoneId: "coat",
        host: { kind: "object", objectId: "keeper" },
      },
      {
        ...zone,
        zoneId: "floor",
        host: {
          kind: "region",
          regionId: "hall",
          frameId: "hall-frame",
          frameVersion: 1,
          min: ["0", "0"],
          max: ["100", "100"],
        },
      },
    ],
  };
  const scratched = step(projection, [{ op: "set_surfaces", surfaces }]);
  expect(scratched.surfaces).toEqual(surfaces);
  // The keeper leaves: its coat's zone goes with it, and the floor's mark no longer names it.
  const left = step(scratched, removeKeeper);
  expect(left.surfaces?.zones.map((item) => item.zoneId)).toEqual(["floor"]);
  expect(left.surfaces?.zones[0]?.marks).toEqual([{ ...mark, actorId: null }]);
  expect(step(scratched, [{ op: "set_surfaces", surfaces: null }])).not.toHaveProperty("surfaces");
});
